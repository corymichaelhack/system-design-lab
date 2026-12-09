require "digest"
require "redis-client"
require_relative "circuit_breaker"

# Per-client rate limit for POST /shorten: a token bucket in Redis, shared by every
# app instance, so a client gets one limit, not one per instance.
#
# Each client has `burst` tokens and gets `per_minute` more each minute, up to
# `burst`. A request takes a token; with none left it's refused, and Retry-After
# says when the next token arrives. The logic runs inside Redis (token_bucket.lua)
# so concurrent requests can't both take the last token.
#
# Redis is optional here too: if it's down, requests are allowed (fail open), the
# same circuit breaker as the cache skips it for a few seconds, and the
# :unavailable metric shows the limiter is off. Failing closed would turn a Redis
# outage into a write outage.
class RateLimiter
  KEY_PREFIX = "ratelimit:shorten:"
  SCRIPT = File.read(File.join(__dir__, "token_bucket.lua"))
  SHA = Digest::SHA1.hexdigest(SCRIPT)

  # allowed: true or false. retry_after: whole seconds until a request would be
  # allowed (0 when allowed). remaining: whole tokens left.
  Result = Data.define(:allowed, :retry_after, :remaining)

  # redis:    anything with `call(command, *args)`, e.g. a RedisClient pool
  # on_check: called with :allowed, :limited or :unavailable, for metrics
  # log:      called with a line when the circuit opens or closes
  def initialize(redis:, burst:, per_minute:,
                 breaker: CircuitBreaker.new(threshold: 3, cooldown: 5),
                 on_check: ->(_) {}, log: ->(message) { warn(message) })
    @redis = redis
    @burst = burst
    @rate = per_minute / 60.0
    @breaker = breaker
    @on_check = on_check
    @log = log
  end

  def check(client)
    return unavailable unless @breaker.allow?

    allowed, remaining, wait = run_script(KEY_PREFIX + client)
    @log.call("rate limit: Redis is back, limiting again") if @breaker.success!
    @on_check.call(allowed == 1 ? :allowed : :limited)
    Result.new(allowed: allowed == 1, retry_after: allowed == 1 ? 0 : Float(wait).ceil.clamp(1..),
               remaining: Float(remaining).floor)
  rescue RedisClient::Error => e
    if @breaker.failure!
      @log.call("rate limit: Redis unavailable (#{e.message}); not limiting, retrying in a few seconds")
    end
    unavailable
  end

  private

  def unavailable
    @on_check.call(:unavailable)
    Result.new(allowed: true, retry_after: 0, remaining: @burst)
  end

  # EVALSHA sends only the script's hash. Redis forgets scripts when it restarts
  # (NOSCRIPT); EVAL then sends the whole script, which Redis also caches.
  def run_script(key)
    @redis.call("EVALSHA", SHA, 1, key, @burst, @rate)
  rescue RedisClient::NoScriptError
    @redis.call("EVAL", SCRIPT, 1, key, @burst, @rate)
  end
end
