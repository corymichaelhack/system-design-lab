require "minitest/autorun"
require_relative "../lib/url_store"

# A stand-in for PgPool that answers the lookup query from a hash. Set `down = true`
# to make it fail the way PgPool does when its database can't be reached.
class FakeDbPool
  Result = Struct.new(:rows) do
    def ntuples = rows.size
    def getvalue(row, col) = rows[row][col]
  end

  attr_reader :queries
  attr_accessor :down

  def initialize(links = {})
    @links = links
    @queries = 0
    @down = false
  end

  def size = 5
  def available = 5

  def with(retry_once: false)
    @queries += 1
    raise PgPool::Unavailable, 'could not translate host name "db-replica" to address' if down

    yield self
  end

  def exec_params(_sql, params)
    long_url = @links[params.first]
    Result.new(long_url ? [[long_url, nil]] : [])
  end
end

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

  def test_without_a_replica_everything_goes_to_the_primary
    store = UrlStore.new(primary: @primary)

    assert_equal "https://example.com/a", store.find("abc")
    assert_equal({ primary: { size: 5, available: 5 } }, store.pool_stats)
  end
end
