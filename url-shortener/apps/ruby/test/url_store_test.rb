require "minitest/autorun"
require_relative "../lib/url_store"
require_relative "fake_db_pool"

class UrlStoreTest < Minitest::Test
  def setup
    @now = 0
    @logs = []
    @primary = FakeDbPool.new("abc" => "https://example.com/a", "new" => "https://example.com/new")
    @replica = FakeDbPool.new("abc" => "https://example.com/a") # hasn't replayed "new" yet
    @store = UrlStore.new(
      primary: @primary, replica: @replica,
      replica_breaker: CircuitBreaker.new(threshold: 3, cooldown: 5, clock: -> { @now }),
      log: ->(message) { @logs << message }
    )
  end

  def test_resolve_gives_a_link_that_never_expires_forever
    assert_equal Link.new(long_url: "https://example.com/a", expires_in: Float::INFINITY), @store.resolve("abc")
    assert_nil @store.resolve("missing")
  end

  def test_insert_stores_a_new_code_on_the_primary_and_refuses_a_taken_one
    assert @store.insert("xyz", "https://example.com/x")
    refute @store.insert("abc", "https://example.com/other")

    assert_equal "https://example.com/x", @primary.links["xyz"]
    assert_equal "https://example.com/a", @primary.links["abc"]
    refute @replica.links.key?("xyz")
  end

  def test_lookups_go_to_the_replica
    assert_equal "https://example.com/a", @store.find("abc")
    assert_equal 0, @primary.queries
  end

  def test_a_link_the_replica_has_not_seen_yet_is_checked_on_the_primary
    assert_equal "https://example.com/new", @store.find("new")
    assert_nil @store.find("missing")
    assert_equal 2, @primary.queries
  end

  def test_reads_fall_back_to_the_primary_when_the_replica_is_down
    @replica.down = true

    assert_equal "https://example.com/a", @store.find("abc")
    assert_equal 1, @primary.queries
  end

  def test_a_down_replica_is_skipped_after_three_failures_and_tried_again_later
    @replica.down = true
    5.times { assert_equal "https://example.com/a", @store.find("abc") }
    assert_equal 3, @replica.queries # the last two skipped it
    assert_equal 1, @logs.size
    assert_match "reading from the primary", @logs.first

    @replica.down = false
    @now += 5
    @store.find("abc")
    assert_equal 4, @replica.queries
    assert_equal "db: replica is back, circuit closed", @logs.last
  end

  # --- GET /{code}/stats: read like a lookup -----------------------------------

  def test_stats_come_from_the_replica
    replica = FakeDbPool.new({ "abc" => "https://example.com/a" }, { "abc" => [7, 1_800_000_000.5] })
    store = UrlStore.new(primary: @primary, replica: replica)

    assert_equal({ clicks: 7, last_click_at: Time.at(1_800_000_000.5) }, store.stats("abc"))
    assert_equal 0, @primary.queries
  end

  def test_a_link_with_no_clicks_yet_has_zero
    assert_equal({ clicks: 0, last_click_at: nil }, @store.stats("abc"))
  end

  def test_stats_for_a_link_the_replica_has_not_seen_yet_are_read_on_the_primary
    assert_equal({ clicks: 0, last_click_at: nil }, @store.stats("new"))
    assert_nil @store.stats("missing")
    assert_equal 2, @primary.queries
  end

  def test_without_a_replica_everything_goes_to_the_primary
    store = UrlStore.new(primary: @primary)

    assert_equal "https://example.com/a", store.find("abc")
    assert_equal({ primary: { size: 5, available: 5 } }, store.pool_stats)
  end
end
