# Cache-aside in front of UrlStore: same `find` / `create` interface, so the
# app doesn't know whether a cache is there.
#
#   find:   Redis first. Hit → done. Miss → Postgres, then store the answer in
#           Redis with a TTL. Unknown codes are cached too, briefly.
#   create: write to Postgres, then delete the code's key, so an earlier cached
#           "not found" for that code can't hide the new link.
#
# Redis is optional: if it's down, reads and writes go straight to Postgres. The
# Weekend 2 "stop Redis" experiment showed the alternative: every read a 500, and
# writes that were saved but reported as failed. A circuit breaker stops trying
# Redis for a few seconds after repeated failures, so a hung Redis can't add its
# timeout to every request.
#
# Falling back is only safe while Postgres can take the full read load on its own.
# Measured: 3 instances at 5,000 req/s put Postgres at 77% CPU without the cache.
#
# fallback: false (CACHE_FALLBACK=false) brings that alternative back on purpose,
# for a course mission: with Redis unavailable, every request raises Unavailable
# and the app answers 503. The circuit breaker still works, so the errors come
# fast instead of after a timeout each. A Redis that answers with an error (full)
# is not unavailable, so it behaves the same in both modes.
require "redis-client"
require_relative "circuit_breaker"
require_relative "link"

class CachedUrlStore
  KEY_PREFIX = "url:"
  NOT_FOUND = "" # stored for unknown codes; no real long URL is empty

  # What redis_call returns instead of a result when Redis wasn't usable.
  Failure = Data.define(:reason)
  UNAVAILABLE = Failure.new(:unavailable) # circuit open, or Redis unreachable or too slow
  REFUSED = Failure.new(:refused) # Redis answered with an error, e.g. out of memory

  # Raised only with fallback: false, when Redis was UNAVAILABLE.
  class Unavailable < StandardError; end

  # redis:     anything with `call(command, *args)`, e.g. a RedisClient pool
  # ttl:       seconds to keep a found link (with ±10% jitter)
  # breaker:   decides when to skip Redis (see CircuitBreaker)
  # on_lookup: called with :hit, :negative_hit, :miss or :unavailable, for metrics
  # on_write:  called after each miss with :stored, :refused or :unavailable: did
  #            the answer get into the cache? A full Redis still answers GETs, so
  #            without this its refusals look like ordinary misses.
  # log:       called with a line when the circuit opens or closes
  # fallback:  false raises Unavailable instead of using Postgres alone (see above)
  def initialize(store, redis:, ttl:, negative_ttl:, fallback: true,
                 breaker: CircuitBreaker.new(threshold: 3, cooldown: 5),
                 on_lookup: ->(_) {}, on_write: ->(_) {}, log: ->(message) { warn(message) },
                 clock: -> { Time.now }, random: Random.new)
    @store = store
    @redis = redis
    @ttl = ttl
    @negative_ttl = negative_ttl
    @fallback = fallback
    @breaker = breaker
    @on_lookup = on_lookup
    @on_write = on_write
    @log = log
    @clock = clock
    @random = random
  end

  def pool_stats = @store.pool_stats

  # Never cached: counts change every second, so a cached copy would only be staler.
  def stats(code) = @store.stats(code)

  def create(long_url)
    code = @store.create(long_url)
    # If this fails, a cached "not found" for the code can hide the new link for
    # up to negative_ttl seconds. Better than a 500 for a link that was saved.
    # Without the fallback the request fails here anyway, after the link is saved:
    # the old behaviour, where the user is told it failed and may create it twice.
    give_up_if_unavailable(redis_call("DEL", key(code)))
    code
  end

  # Returns the long URL, or nil if the code is unknown or expired.
  def find(code) = read(code, with_ttl: false)&.long_url

  # Returns a Link: the long URL and how many seconds that answer stays true, for
  # the edge's TTL. On a hit, the cache entry's remaining TTL, which never outlives
  # the link; that takes a PTTL in the same round trip as the GET. Or nil.
  def resolve(code) = read(code, with_ttl: true)

  private

  def key(code) = "#{KEY_PREFIX}#{code}"

  def read(code, with_ttl:)
    reply = with_ttl ? redis_guard { @redis.pipelined { |p| p.call("GET", key(code)); p.call("PTTL", key(code)) } } \
                     : redis_call("GET", key(code))
    if reply.is_a?(Failure)
      @on_lookup.call(:unavailable)
      give_up_if_unavailable(reply)
      return Link.from(@store.lookup(code), now: @clock.call)
    end

    cached, ttl_ms = with_ttl ? reply : [reply, nil]
    if cached
      @on_lookup.call(cached == NOT_FOUND ? :negative_hit : :hit)
      return nil if cached == NOT_FOUND

      # PTTL is -1 for a key without a TTL and -2 for one that's gone: don't trust either.
      return Link.new(long_url: cached, expires_in: ttl_ms && [ttl_ms, 0].max / 1000.0)
    end

    @on_lookup.call(:miss)
    link = @store.lookup(code)
    if link
      ttl = ttl_for(link[:expires_at])
      fill(code, link[:long_url], ttl) if ttl.positive?
    else
      fill(code, NOT_FOUND, @negative_ttl)
    end
    Link.from(link, now: @clock.call)
  end

  def fill(code, value, ttl)
    result = redis_call("SET", key(code), value, "EX", ttl)
    @on_write.call(result.is_a?(Failure) ? result.reason : :stored)
    give_up_if_unavailable(result)
  end

  # With fallback: false, an unreachable Redis fails the request: no plan B.
  def give_up_if_unavailable(result)
    raise Unavailable, "Redis unavailable and CACHE_FALLBACK is off" if result == UNAVAILABLE && !@fallback
  end

  # Runs one Redis command. Returns its result, or a Failure: UNAVAILABLE if the
  # circuit is open or Redis didn't answer, REFUSED if Redis answered with an
  # error. Never raises for Redis errors.
  def redis_call(*command) = redis_guard { @redis.call(*command) }

  # The same for any Redis work in the block, e.g. a pipeline.
  def redis_guard
    return UNAVAILABLE unless @breaker.allow?

    result = yield
    @log.call("cache: Redis is back, circuit closed") if @breaker.success!
    result
  rescue RedisClient::Error => e
    if @breaker.failure!
      @log.call("cache: Redis unavailable (#{e.class}: #{e.message}); using Postgres only, retrying in a few seconds")
    end
    e.is_a?(RedisClient::CommandError) ? REFUSED : UNAVAILABLE
  end

  # Jitter spreads expiries out: links cached in the same second (say, right after
  # a restart) won't all expire, and all hit Postgres, in the same second later.
  # A link with an expiry date is never cached past it.
  def ttl_for(expires_at)
    ttl = (@ttl * (0.9 + 0.2 * @random.rand)).round
    return ttl unless expires_at

    [ttl, (expires_at - @clock.call).floor].min
  end
end
