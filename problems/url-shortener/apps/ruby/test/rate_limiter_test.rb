require "minitest/autorun"
require "securerandom"
require_relative "../lib/rate_limiter"

# The token bucket itself runs inside Redis (token_bucket.lua), so these tests use
# the real Redis from docker compose. They skip when it isn't reachable.
class RateLimiterRedisTest < Minitest::Test
  def setup
    @redis = RedisClient.config(url: ENV.fetch("REDIS_URL", "redis://cache:6379"), connect_timeout: 0.5)
                        .new_pool(size: 50, timeout: 2)
    @redis.call("PING")
  rescue RedisClient::Error, KeyError
    skip "no Redis at REDIS_URL"
  end

  def teardown
    @redis&.call("DEL", *@clients.map { |c| RateLimiter::KEY_PREFIX + c }) if @clients&.any?
  end

  def client
    (@clients ||= []) << "test-#{SecureRandom.hex(6)}"
    @clients.last
  end

  def limiter(burst:, per_minute:, **opts)
    RateLimiter.new(redis: @redis, burst: burst, per_minute: per_minute, **opts)
  end

  def test_allows_the_burst_then_refuses_with_retry_after
    ip = client
    rl = limiter(burst: 3, per_minute: 30) # one token every 2 s

    assert_equal [true, true, true], Array.new(3) { rl.check(ip).allowed }
    refused = rl.check(ip)
    refute refused.allowed
    assert_equal 2, refused.retry_after # a whole token takes 2 s
    assert_equal 0, refused.remaining
  end

  def test_each_client_has_its_own_bucket
    a = client
    b = client
    rl = limiter(burst: 1, per_minute: 1)

    assert rl.check(a).allowed
    refute rl.check(a).allowed
    assert rl.check(b).allowed
  end

  def test_tokens_refill_over_time
    ip = client
    rl = limiter(burst: 1, per_minute: 600) # one token every 0.1 s

    assert rl.check(ip).allowed
    refute rl.check(ip).allowed
    sleep 0.15
    assert rl.check(ip).allowed
  end

  def test_an_idle_bucket_expires_once_it_would_be_full
    ip = client
    limiter(burst: 10, per_minute: 60).check(ip) # full again after 10 s

    assert_equal 10, @redis.call("TTL", RateLimiter::KEY_PREFIX + ip)
  end

  # The reason the bucket lives in a Lua script: 50 requests at once, across 50
  # connections, must not share out more than the 10 tokens there are.
  def test_concurrent_requests_cannot_take_more_tokens_than_exist
    ip = client
    rl = limiter(burst: 10, per_minute: 1)

    results = Array.new(50) { Thread.new { rl.check(ip).allowed } }.map(&:value)
    assert_equal 10, results.count(true)
  end

  def test_works_after_redis_forgets_the_script
    ip = client
    rl = limiter(burst: 2, per_minute: 1)
    assert rl.check(ip).allowed

    @redis.call("SCRIPT", "FLUSH") # what a Redis restart does
    assert rl.check(ip).allowed
    refute rl.check(ip).allowed
  end
end

# Redis down: requests are allowed (fail open), behind a circuit breaker.
class RateLimiterRedisDownTest < Minitest::Test
  class DownRedis
    attr_reader :calls

    def initialize = @calls = 0

    def call(*)
      @calls += 1
      raise RedisClient::CannotConnectError, "getaddrinfo: Name or service not known"
    end
  end

  def setup
    @now = 0
    @logs = []
    @checks = []
    @redis = DownRedis.new
    @limiter = RateLimiter.new(
      redis: @redis, burst: 30, per_minute: 30,
      breaker: CircuitBreaker.new(threshold: 3, cooldown: 5, clock: -> { @now }),
      on_check: ->(result) { @checks << result }, log: ->(m) { @logs << m }
    )
  end

  def test_allows_requests_and_stops_asking_redis_after_three_failures
    5.times { assert @limiter.check("172.18.0.1").allowed }

    assert_equal 3, @redis.calls # the last two skipped Redis
    assert_equal [:unavailable] * 5, @checks
    assert_equal 1, @logs.size
    assert_match "not limiting", @logs.first
  end
end
