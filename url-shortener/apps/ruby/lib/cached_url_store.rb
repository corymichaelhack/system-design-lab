# Cache-aside in front of UrlStore: same `find` / `create` interface, so the
# app doesn't know whether a cache is there.
#
#   find:   Redis first. Hit → done. Miss → Postgres, then store the answer in
#           Redis with a TTL. Unknown codes are cached too, briefly.
#   create: write to Postgres, then delete the code's key, so an earlier cached
#           "not found" for that code can't hide the new link.
#
# Deliberately no fallback if Redis is down: the Weekend 2 "stop Redis" experiment
# shows what happens without one, before we add it.
class CachedUrlStore
  KEY_PREFIX = "url:"
  NOT_FOUND = "" # stored for unknown codes; no real long URL is empty

  # redis:     anything with `call(command, *args)`, e.g. a RedisClient pool
  # ttl:       seconds to keep a found link (with ±10% jitter)
  # on_lookup: called with :hit, :negative_hit or :miss, for metrics
  def initialize(store, redis:, ttl:, negative_ttl:, on_lookup: ->(_) {},
                 clock: -> { Time.now }, random: Random.new)
    @store = store
    @redis = redis
    @ttl = ttl
    @negative_ttl = negative_ttl
    @on_lookup = on_lookup
    @clock = clock
    @random = random
  end

  def pool_stats = @store.pool_stats

  def create(long_url)
    code = @store.create(long_url)
    @redis.call("DEL", key(code))
    code
  end

  # Returns the long URL, or nil if the code is unknown or expired.
  def find(code)
    cached = @redis.call("GET", key(code))
    if cached
      @on_lookup.call(cached == NOT_FOUND ? :negative_hit : :hit)
      return cached == NOT_FOUND ? nil : cached
    end

    @on_lookup.call(:miss)
    link = @store.lookup(code)
    if link
      ttl = ttl_for(link[:expires_at])
      @redis.call("SET", key(code), link[:long_url], "EX", ttl) if ttl.positive?
      link[:long_url]
    else
      @redis.call("SET", key(code), NOT_FOUND, "EX", @negative_ttl)
      nil
    end
  end

  private

  def key(code) = "#{KEY_PREFIX}#{code}"

  # Jitter spreads expiries out: links cached in the same second (say, right after
  # a restart) won't all expire, and all hit Postgres, in the same second later.
  # A link with an expiry date is never cached past it.
  def ttl_for(expires_at)
    ttl = (@ttl * (0.9 + 0.2 * @random.rand)).round
    return ttl unless expires_at

    [ttl, (expires_at - @clock.call).floor].min
  end
end
