require "minitest/autorun"
require_relative "../lib/cached_url_store"

# A stand-in for Redis that records each key's TTL.
class FakeRedis
  attr_reader :data, :ttls

  def initialize
    @data = {}
    @ttls = {}
  end

  def call(command, key, *args)
    case command
    when "GET" then @data[key]
    when "DEL" then @ttls.delete(key); @data.delete(key) ? 1 : 0
    when "SET"
      @data[key] = args[0]
      @ttls[key] = args[2] # SET key value EX ttl
      "OK"
    else raise "unexpected #{command}"
    end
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

  def pool_stats = { size: 5, available: 5 }
end

class CachedUrlStoreTest < Minitest::Test
  NOW = Time.at(1_800_000_000)

  def setup
    @redis = FakeRedis.new
    @results = []
  end

  def cached(store, ttl: 3600, negative_ttl: 30)
    CachedUrlStore.new(store, redis: @redis, ttl: ttl, negative_ttl: negative_ttl,
                       clock: -> { NOW }, random: Random.new(1),
                       on_lookup: ->(result) { @results << result })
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

  def test_pool_stats_come_from_the_database_store
    assert_equal({ size: 5, available: 5 }, cached(FakeStore.new).pool_stats)
  end
end
