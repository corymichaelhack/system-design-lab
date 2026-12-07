require "minitest/autorun"
require_relative "../lib/pg_pool"

# A stand-in for PG::Connection that behaves like the real one when its server goes
# away (checked against pg 1.7): status stays OK until something reads the socket,
# then the connection is BAD for good until #reset reconnects it. A failed #reset
# leaves it "finished": then even #status raises, until a later #reset works.
class FakePgConn
  attr_reader :resets, :reset_attempts
  attr_accessor :server_down, :break_next_query, :fail_next_query

  def initialize
    @resets = 0
    @reset_attempts = 0
    @closed_by_server = false
    @bad = false
    @finished = false
  end

  def finished? = @finished

  def status
    raise PG::ConnectionBad, "connection is closed" if @finished

    @bad ? PG::CONNECTION_BAD : PG::CONNECTION_OK
  end

  # What a Postgres restart does to an idle connection.
  def close_from_server! = @closed_by_server = true

  def check_socket
    raise PG::ConnectionBad, "connection is closed" if @finished
    raise PG::ConnectionBad, "PQsocket() can't get socket descriptor" if @bad
    return unless @closed_by_server

    @bad = true
    raise PG::ConnectionBad, "server closed the connection unexpectedly"
  end

  def reset
    @reset_attempts += 1
    if server_down
      @finished = true
      raise PG::ConnectionBad, 'could not translate host name "db" to address'
    end

    @resets += 1
    @finished = false
    @closed_by_server = false
    @bad = false
  end

  def exec(_sql)
    check_socket
    if break_next_query # the server dies while running this query
      self.break_next_query = false
      @bad = true
      raise PG::ConnectionBad, "server closed the connection unexpectedly"
    end
    if (error = fail_next_query) # a bad query on a healthy connection
      self.fail_next_query = nil
      raise error
    end
    "result"
  end
end

class PgPoolTest < Minitest::Test
  def setup
    @conn = FakePgConn.new
    @pool = PgPool.new("postgres://test", size: 1, connect: ->(_url) { @conn })
    @runs = 0
  end

  def query(retry_once:)
    @pool.with(retry_once: retry_once) do |conn|
      @runs += 1
      conn.exec("SELECT 1")
    end
  end

  def test_replaces_a_connection_the_server_closed_while_it_was_idle
    query(retry_once: false)
    @conn.close_from_server!

    # A write: no retry allowed, and none needed, because the check happens first.
    assert_equal "result", query(retry_once: false)
    assert_equal 1, @conn.resets
    assert_equal 2, @runs
  end

  def test_a_read_retries_once_if_the_connection_breaks_mid_query
    @conn.break_next_query = true

    assert_equal "result", query(retry_once: true)
    assert_equal 2, @runs
    assert_equal 1, @conn.resets
  end

  def test_a_write_never_retries_and_reports_the_database_unavailable
    @conn.break_next_query = true

    error = assert_raises(PgPool::Unavailable) { query(retry_once: false) }
    assert_match "server closed the connection", error.message
    assert_equal 1, @runs

    # The broken connection is replaced on its next use.
    assert_equal "result", query(retry_once: false)
    assert_equal 1, @conn.resets
  end

  def test_query_errors_pass_through_unchanged_without_a_retry
    @conn.fail_next_query = PG::UndefinedTable.new('relation "nope" does not exist')

    assert_raises(PG::UndefinedTable) { query(retry_once: true) }
    assert_equal 1, @runs
    assert_equal 0, @conn.resets
  end

  def test_a_statement_postgres_cancelled_is_unavailable_without_a_retry
    @conn.fail_next_query = PG::QueryCanceled.new("canceling statement due to statement timeout")

    error = assert_raises(PgPool::Unavailable) { query(retry_once: true) }
    assert_match "statement timeout", error.message
    assert_equal 1, @runs # even a read doesn't retry
    assert_equal 0, @conn.resets # the connection is fine: Postgres cancelled only the statement

    assert_equal "result", query(retry_once: true)
  end

  def test_statement_timeout_goes_to_postgres_in_milliseconds
    assert_equal({ connect_timeout: 2, options: "-c statement_timeout=200" }, PgPool.settings(0.2))
    assert_equal({ connect_timeout: 2 }, PgPool.settings(nil)) # no limit
  end

  def test_database_down_is_unavailable_after_one_retry
    @conn.close_from_server!
    @conn.server_down = true

    error = assert_raises(PgPool::Unavailable) { query(retry_once: true) }
    assert_match "could not translate host name", error.message # the real reason
    assert_equal 2, @conn.reset_attempts # tried, then retried once
    assert_equal 0, @runs # never got a working connection to run the block on

    @conn.server_down = false
    assert_equal "result", query(retry_once: true)
  end

  def test_reports_how_long_each_caller_waited_for_a_connection
    waits = Queue.new
    pool = PgPool.new("postgres://test", size: 1, connect: ->(_url) { FakePgConn.new },
                                         on_wait: ->(seconds) { waits << seconds })

    holding = Queue.new
    holder = Thread.new { pool.with { holding << true; sleep 0.05 } }
    holding.pop # the only connection is now taken
    pool.with { }
    holder.join

    first, second = waits.pop, waits.pop
    assert_operator first, :<, 0.01 # the holder found the connection free
    assert_operator second, :>=, 0.04 # this caller waited for the holder to finish
  end

  def test_cannot_open_a_new_connection
    pool = PgPool.new("postgres://test", size: 1, connect: ->(_url) { raise PG::ConnectionBad, "connection refused" })

    error = assert_raises(PgPool::Unavailable) { pool.with { flunk "no connection to yield" } }
    assert_match "connection refused", error.message
  end
end
