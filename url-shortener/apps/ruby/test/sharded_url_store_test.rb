require "minitest/autorun"
require_relative "../lib/sharded_url_store"
require_relative "fake_db_pool"

class ShardedUrlStoreTest < Minitest::Test
  # Codes before "n" live on shard-0, the rest on shard-1.
  ROUTER = Object.new.tap { |router| def router.shard_for(code) = code < "n" ? "shard-0" : "shard-1" }
  # After adding shard-2: codes from "g" to before "n" move there from shard-0.
  NEW_ROUTER = Object.new.tap do |router|
    def router.shard_for(code) = if code < "g" then "shard-0" elsif code < "n" then "shard-2" else "shard-1" end
  end

  def setup
    @collisions = 0
    @picks = []
    @pools = { "shard-0" => FakeDbPool.new("abc" => "https://example.com/a", "hij" => "https://example.com/h"),
               "shard-1" => FakeDbPool.new("xyz" => "https://example.com/x"),
               "shard-2" => FakeDbPool.new }
    @store = store(ShardLayout.new(router: ROUTER, old_router: nil))
  end

  def store(layout)
    ShardedUrlStore.new(
      shards: @pools.transform_values { UrlStore.new(primary: _1) },
      layout: layout,
      codes: RandomCodes.new(length: 7, on_collision: -> { @collisions += 1 }, random: ->(_) { @picks.shift })
    )
  end

  # Moving from ROUTER to NEW_ROUTER, before the copy has reached "hij".
  def moving = store(ShardLayout.new(router: NEW_ROUTER, old_router: ROUTER))

  def test_a_new_link_is_stored_on_the_shard_its_code_routes_to
    @picks = %w[bbbbbbb yyyyyyy]

    assert_equal "bbbbbbb", @store.create("https://example.com/b")
    assert_equal "yyyyyyy", @store.create("https://example.com/y")
    assert_equal [true, false, false], @pools.values.map { _1.links.key?("bbbbbbb") }
    assert_equal [false, true, false], @pools.values.map { _1.links.key?("yyyyyyy") }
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
    assert_equal %w[shard-0 shard-1 shard-2], @store.pool_stats.keys
    assert_equal({ size: 5, available: 5 }, @store.pool_stats["shard-1"])
  end

  def test_while_moving_a_read_asks_the_new_owner_then_the_old_one
    assert_equal "https://example.com/h", moving.find("hij")
    assert_equal({ clicks: 0, last_click_at: nil }, moving.stats("hij"))
    assert_equal [2, 2], [@pools["shard-2"].queries, @pools["shard-0"].queries]
  end

  def test_while_moving_a_code_already_copied_is_read_from_its_new_owner_only
    @pools["shard-2"].links["hij"] = "https://example.com/h"

    assert_equal "https://example.com/h", moving.find("hij")
    assert_equal 0, @pools["shard-0"].queries
  end

  def test_while_moving_an_unknown_code_whose_owner_did_not_change_is_asked_for_once
    assert_nil moving.find("xxx") # shard-1 before and after

    assert_equal 1, @pools["shard-1"].queries
  end

  # A new link goes where both layouts look for it, so an instance that hasn't
  # switched layouts yet still finds it.
  def test_while_moving_new_links_get_codes_that_stay_on_their_shard
    @picks = %w[hhhhhhh bbbbbbb] # hhhhhhh would move from shard-0 to shard-2

    assert_equal "bbbbbbb", moving.create("https://example.com/b")
    assert @pools["shard-0"].links.key?("bbbbbbb")
    assert_equal 0, @collisions
  end
end
