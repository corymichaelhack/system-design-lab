require "minitest/autorun"
require_relative "../lib/cached_url_store"

# A stand-in for Redis that records each key's TTL. Set `down = true` to make every
# call fail the way redis-client does when it can't connect, or `full = true` to
# refuse every SET the way Redis does when it hits maxmemory and can't evict enough.
class FakeRedis
  attr_reader :data, :ttls, :calls
  attr_accessor :down, :full

  def initialize
    @data = {}
    @ttls = {}
    @calls = 0
    @down = false
    @full = false
  end

  def call(command, key, *args)
    @calls += 1
    raise RedisClient::CannotConnectError, "getaddrinfo: Name or service not known" if down

    case command
    when "GET" then @data[key]
    when "PTTL" then @data.key?(key) ? @ttls.fetch(key, -0.001) * 1000 : -2 # -1 ms: no TTL; -2: no key
    when "DEL" then @ttls.delete(key); @data.delete(key) ? 1 : 0
    when "SET"
      raise RedisClient::OutOfMemoryError, "OOM command not allowed when used memory > 'maxmemory'." if full

      @data[key] = args[0]
      @ttls[key] = args[2] # SET key value EX ttl
      "OK"
    else raise "unexpected #{command}"
    end
  end
end

class FakeRedis
  # Runs the commands one by one and returns their results, as one round trip would.
  def pipelined
    commands = []
    pipeline = Object.new
    pipeline.define_singleton_method(:call) { |*command| commands << command }
    yield pipeline
    commands.map { |command| call(*command) }
  end
end

# A stand-in for UrlStore that counts how often the database is asked.
class FakeStore
  attr_reader :lookups

  def initialize(links = {})
    @links = links
    @lookups = 0
    @next_code = "100000"
  end

  def lookup(code)
    @lookups += 1
    @links[code]
  end

  def create(long_url)
    code = @next_code
    @links[code] = { long_url: long_url, expires_at: nil }
    code
  end

  def pool_stats = { primary: { size: 5, available: 5 } }

  def stats(code) = { clicks: 3, last_click_at: nil, code: code }
end

class CachedUrlStoreTest < Minitest::Test
  NOW = Time.at(1_800_000_000)

  def setup
    @redis = FakeRedis.new
    @results = []
    @writes = []
    @logs = []
    @now = 0.0 # the circuit breaker's monotonic clock, in seconds
  end

  # Leaves `fallback` out unless a test sets it, so most tests check the default.
  def cached(store, ttl: 3600, negative_ttl: 30, **options)
    breaker = CircuitBreaker.new(threshold: 3, cooldown: 5, clock: -> { @now })
    CachedUrlStore.new(store, redis: @redis, ttl: ttl, negative_ttl: negative_ttl,
                       breaker: breaker, log: ->(message) { @logs << message },
                       clock: -> { NOW }, random: Random.new(1),
                       on_lookup: ->(result) { @results << result },
                       on_write: ->(result) { @writes << result }, **options)
  end

  def known_link_store
    FakeStore.new("abc123" => { long_url: "https://a.example", expires_at: nil })
  end

  def test_miss_reads_the_database_then_hits_the_cache
    store = FakeStore.new("abc123" => { long_url: "https://a.example", expires_at: nil })
    cache = cached(store)

    assert_equal "https://a.example", cache.find("abc123")
    assert_equal "https://a.example", cache.find("abc123")
    assert_equal 1, store.lookups, "second read should not touch the database"
    assert_equal %i[miss hit], @results
  end

  def test_ttl_has_jitter_within_ten_percent
    store = FakeStore.new("abc123" => { long_url: "https://a.example", expires_at: nil })
    cached(store, ttl: 1000).find("abc123")

    assert_includes 900..1100, @redis.ttls["url:abc123"]
  end

  def test_ttl_never_outlives_the_links_expiry
    store = FakeStore.new("abc123" => { long_url: "https://a.example", expires_at: NOW + 120 })
    cached(store, ttl: 3600).find("abc123")

    assert_equal 120, @redis.ttls["url:abc123"]
  end

  def test_link_expiring_within_a_second_is_not_cached
    store = FakeStore.new("abc123" => { long_url: "https://a.example", expires_at: NOW + 0.5 })

    assert_equal "https://a.example", cached(store).find("abc123")
    refute @redis.data.key?("url:abc123")
    assert_empty @writes, "no SET was sent, so there is no write to count"
  end

  # resolve: the answer plus how long it stays true, so the app can cap how long the
  # edge keeps a redirect. Never past the link's expiry.
  def test_resolve_on_a_hit_gives_the_cache_entrys_remaining_life
    cache = cached(known_link_store)
    cache.find("abc123")
    @redis.ttls["url:abc123"] = 42 # as if most of the hour had passed

    assert_equal Link.new(long_url: "https://a.example", expires_in: 42.0), cache.resolve("abc123")
  end

  def test_resolve_on_a_miss_gives_the_links_own_expiry
    store = FakeStore.new("abc123" => { long_url: "https://a.example", expires_at: NOW + 120 },
                          "def456" => { long_url: "https://b.example", expires_at: nil })
    cache = cached(store)

    assert_equal 120.0, cache.resolve("abc123").expires_in
    assert_equal Float::INFINITY, cache.resolve("def456").expires_in
  end

  def test_resolve_of_an_unknown_code_is_nil
    cache = cached(FakeStore.new)

    assert_nil cache.resolve("nope00")
    assert_nil cache.resolve("nope00"), "the cached not-found, too"
  end

  def test_resolve_with_redis_down_gives_the_links_own_expiry
    @redis.down = true
    store = FakeStore.new("abc123" => { long_url: "https://a.example", expires_at: NOW + 120 })

    assert_equal 120.0, cached(store).resolve("abc123").expires_in
  end

  def test_unknown_codes_are_cached_briefly
    store = FakeStore.new
    cache = cached(store, negative_ttl: 30)

    assert_nil cache.find("nope00")
    assert_nil cache.find("nope00")
    assert_equal 1, store.lookups, "second miss should come from the cache"
    assert_equal 30, @redis.ttls["url:nope00"]
    assert_equal %i[miss negative_hit], @results
  end

  def test_create_clears_a_cached_not_found
    store = FakeStore.new
    cache = cached(store)
    assert_nil cache.find("100000") # someone guesses the next code first

    code = cache.create("https://new.example")

    assert_equal "100000", code
    assert_equal "https://new.example", cache.find("100000")
  end

  def test_each_miss_reports_whether_its_cache_write_was_stored
    cache = cached(known_link_store)

    cache.find("abc123") # miss: caches the link
    cache.find("abc123") # hit: nothing to write
    cache.find("nope00") # miss: caches "not found"

    assert_equal %i[stored stored], @writes
  end

  # --- Redis full: it answers, but refuses writes ------------------------------

  def test_a_full_redis_refuses_writes_and_the_refusal_is_reported
    @redis.full = true
    store = known_link_store
    cache = cached(store)

    assert_equal "https://a.example", cache.find("abc123")
    assert_equal "https://a.example", cache.find("abc123")
    assert_equal 2, store.lookups, "nothing was cached, so both reads went to the database"
    assert_equal %i[miss miss], @results, "to the lookup metric this looks like ordinary misses"
    assert_equal %i[refused refused], @writes, "the write metric shows why"
  end

  def test_click_stats_are_never_cached
    cache = cached(known_link_store)

    2.times { assert_equal({ clicks: 3, last_click_at: nil, code: "abc123" }, cache.stats("abc123")) }
    assert_equal 0, @redis.calls, "counts change every second; a cached copy would only be staler"
  end

  def test_pool_stats_come_from_the_database_store
    assert_equal({ primary: { size: 5, available: 5 } }, cached(FakeStore.new).pool_stats)
  end

  # --- Redis down: fall back to Postgres -------------------------------------

  def test_reads_fall_back_to_the_database_when_redis_is_down
    @redis.down = true
    cache = cached(known_link_store)

    assert_equal "https://a.example", cache.find("abc123")
    assert_nil cache.find("nope00")
    assert_equal %i[unavailable unavailable], @results
    assert_empty @writes, "with Redis down there's no point trying to fill it"
  end

  def test_a_write_that_fails_after_a_good_read_reports_unavailable
    @redis.define_singleton_method(:call) do |command, *args|
      raise RedisClient::ReadTimeoutError, "Waited 1.0 seconds" if command == "SET"

      super(command, *args)
    end
    cached(known_link_store).find("abc123")

    assert_equal %i[miss], @results
    assert_equal %i[unavailable], @writes
  end

  def test_create_succeeds_when_redis_is_down
    @redis.down = true
    store = FakeStore.new

    assert_equal "100000", cached(store).create("https://new.example"),
                 "the link is saved in Postgres; a failed DEL must not turn that into a 500"
  end

  def test_after_three_failures_redis_is_skipped_for_the_cooldown
    @redis.down = true
    cache = cached(known_link_store)

    5.times { cache.find("abc123") }

    assert_equal 3, @redis.calls, "calls 4 and 5 should skip Redis entirely"
    assert_equal 1, @logs.size, "log once when the circuit opens, not once per request"
  end

  def test_after_the_cooldown_one_success_closes_the_circuit
    @redis.down = true
    cache = cached(known_link_store)
    3.times { cache.find("abc123") } # opens the circuit

    @redis.down = false
    @now += 5
    cache.find("abc123") # trial call: Redis answers (a miss), so the circuit closes
    cache.find("abc123")

    assert_equal %i[unavailable unavailable unavailable miss hit], @results
    assert_equal 2, @logs.size, "one line when it opens, one when it closes"
  end

  def test_a_failed_trial_call_reopens_the_circuit_at_once
    @redis.down = true
    cache = cached(known_link_store)
    3.times { cache.find("abc123") }

    @now += 5
    cache.find("abc123") # trial call fails
    cache.find("abc123") # skipped: the circuit opened again

    assert_equal 4, @redis.calls
  end

  # --- fallback: false, the "no plan B" setting ---------------------------------
  # For a course mission: first see every request fail when the cache goes away,
  # then turn the fallback on and see the errors stop.

  def test_fallback_true_is_the_same_as_the_default
    @redis.down = true
    store = known_link_store
    cache = cached(store, fallback: true)

    assert_equal "https://a.example", cache.find("abc123")
    assert_equal "https://a.example", cache.resolve("abc123").long_url
    assert_equal "100000", cache.create("https://new.example")
    assert_equal "https://a.example", cache.find("abc123"), "the circuit is open now; still Postgres"
  end

  def test_without_fallback_find_fails_when_redis_is_down
    @redis.down = true
    store = known_link_store
    cache = cached(store, fallback: false)

    assert_raises(CachedUrlStore::Unavailable) { cache.find("abc123") }
    assert_equal 0, store.lookups, "no plan B: Postgres is never asked"
    assert_equal %i[unavailable], @results, "the lookup metric still counts it"
  end

  def test_without_fallback_resolve_fails_when_redis_is_down
    @redis.down = true
    store = known_link_store
    cache = cached(store, fallback: false)

    assert_raises(CachedUrlStore::Unavailable) { cache.resolve("abc123") }
    assert_equal 0, store.lookups
    assert_equal %i[unavailable], @results
  end

  def test_without_fallback_create_saves_the_link_then_fails
    @redis.down = true
    store = FakeStore.new
    cache = cached(store, fallback: false)

    assert_raises(CachedUrlStore::Unavailable) { cache.create("https://new.example") }
    @redis.down = false
    assert_equal "https://new.example", cache.find("100000"),
                 "the link was saved in Postgres even though the request reported failure"
  end

  def test_without_fallback_an_open_circuit_fails_fast
    @redis.down = true
    cache = cached(known_link_store, fallback: false)

    5.times { assert_raises(CachedUrlStore::Unavailable) { cache.find("abc123") } }

    assert_equal 3, @redis.calls, "calls 4 and 5 fail at once, without waiting on Redis"
    assert_equal 1, @logs.size, "log once when the circuit opens, not once per request"
    assert_equal %i[unavailable] * 5, @results
  end

  def test_without_fallback_the_circuit_still_closes_after_the_cooldown
    @redis.down = true
    cache = cached(known_link_store, fallback: false)
    3.times { assert_raises(CachedUrlStore::Unavailable) { cache.find("abc123") } }

    @redis.down = false
    @now += 5

    assert_equal "https://a.example", cache.find("abc123")
    assert_equal "https://a.example", cache.find("abc123")
    assert_equal %i[unavailable unavailable unavailable miss hit], @results
  end

  def test_without_fallback_a_cache_write_that_times_out_fails_too
    @redis.define_singleton_method(:call) do |command, *args|
      raise RedisClient::ReadTimeoutError, "Waited 1.0 seconds" if command == "SET"

      super(command, *args)
    end

    assert_raises(CachedUrlStore::Unavailable) { cached(known_link_store, fallback: false).find("abc123") }
    assert_equal %i[unavailable], @writes, "the write metric still counts it"
  end

  def test_without_fallback_a_full_redis_still_answers
    @redis.full = true
    cache = cached(known_link_store, fallback: false)

    assert_equal "https://a.example", cache.find("abc123"),
                 "Redis answered (it refused the write), so it is not unavailable"
    assert_equal %i[refused], @writes
  end
end
