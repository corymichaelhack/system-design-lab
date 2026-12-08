require "minitest/autorun"
require_relative "../lib/sharded_url_store"
require_relative "fake_db_pool"

class ShardedUrlStoreTest < Minitest::Test
  # Codes before "n" live on shard-0, the rest on shard-1.
  ROUTER = Object.new.tap { |router| def router.shard_for(code) = code < "n" ? "shard-0" : "shard-1" }

  def setup
    @collisions = 0
    @picks = []
    @pools = { "shard-0" => FakeDbPool.new("abc" => "https://example.com/a"),
               "shard-1" => FakeDbPool.new("xyz" => "https://example.com/x") }
    @store = ShardedUrlStore.new(
      shards: @pools.transform_values { UrlStore.new(primary: _1) },
      router: ROUTER,
      codes: RandomCodes.new(length: 7, on_collision: -> { @collisions += 1 }, random: ->(_) { @picks.shift })
    )
  end

  def test_a_new_link_is_stored_on_the_shard_its_code_routes_to
    @picks = %w[bbbbbbb yyyyyyy]

    assert_equal "bbbbbbb", @store.create("https://example.com/b")
    assert_equal "yyyyyyy", @store.create("https://example.com/y")
    assert_equal [true, false], @pools.values.map { _1.links.key?("bbbbbbb") }
    assert_equal [false, true], @pools.values.map { _1.links.key?("yyyyyyy") }
  end

  def test_a_code_taken_on_its_shard_is_replaced_by_a_new_one_wherever_that_routes
    @picks = %w[abc zzzzzzz] # abc is taken on shard-0

    assert_equal "zzzzzzz", @store.create("https://example.com/z")
    assert_equal 1, @collisions
    assert @pools["shard-1"].links.key?("zzzzzzz")
  end

  def test_lookups_and_stats_ask_only_the_shard_that_holds_the_code
    assert_equal "https://example.com/x", @store.find("xyz")
    assert_equal({ clicks: 0, last_click_at: nil }, @store.stats("xyz"))
    assert_nil @store.lookup("nope") # routes to shard-1, which doesn't have it
    assert_equal 0, @pools["shard-0"].queries
  end

  def test_pool_stats_name_each_shard
    assert_equal({ "shard-0" => { size: 5, available: 5 }, "shard-1" => { size: 5, available: 5 } }, @store.pool_stats)
  end
end
