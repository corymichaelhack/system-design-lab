require "pg"
require "connection_pool"

# A pool of Postgres connections that replaces connections the server has closed.
#
# Postgres closes every connection when it restarts. ConnectionPool doesn't know
# that: it keeps handing out the dead connections, and every query on them fails
# until the app restarts. So PgPool checks each connection before handing it out.
class PgPool
  # The database can't be reached right now: it's down, restarting, or it dropped
  # the connection. Temporary, so the app answers 503 rather than 500.
  class Unavailable < StandardError; end

  # statement_timeout: seconds Postgres may spend on one statement before it
  # cancels it, or nil for no limit. A statement stuck behind a lock otherwise
  # holds its connection, and the Puma thread waiting on it, until the lock goes.
  # on_wait: called with the seconds each caller waited for a free connection, for
  # metrics. Near zero while the pool has spare connections; it grows when every
  # connection is in use and requests queue for one.
  # prefer_standby: true for reads meant for a standby (a connection string with
  # target_session_attrs=prefer-standby). A promotion keeps the standby's
  # connections open, so without this, after a failover the reads stay on the new
  # primary and the new standby gets none. See #back_to_a_standby. recheck: seconds
  # a connection that found no standby waits before it looks again.
  def initialize(url, size:, statement_timeout: nil, prefer_standby: false, recheck: 5,
                 clock: -> { Process.clock_gettime(Process::CLOCK_MONOTONIC) },
                 connect: ->(u) { PG.connect(u, **PgPool.settings(statement_timeout)) },
                 on_wait: ->(_) {})
    @pool = ConnectionPool.new(size: size, timeout: 5) { connect.call(url) }
    @on_wait = on_wait
    @prefer_standby = prefer_standby
    @recheck = recheck
    @clock = clock
    @looked_at = {} # connection => when it last looked for a standby
    @looked_lock = Mutex.new
  end

  # What each new connection asks for.
  # connect_timeout: without it, connecting to a host that doesn't answer waits
  # for the operating system's TCP timeout, a minute or more.
  # statement_timeout is a Postgres setting for the session, in milliseconds. The
  # server cancels the statement itself, so the connection stays usable; a timer
  # in Ruby would leave the statement running and the connection mid-reply.
  def self.settings(statement_timeout)
    settings = { connect_timeout: 2 }
    settings[:options] = "-c statement_timeout=#{(statement_timeout * 1000).round}" if statement_timeout
    settings
  end

  def size = @pool.size
  def available = @pool.available

  # Yields a working connection.
  #
  # retry_once: true is for reads. If the connection breaks during the block, the
  # block runs once more on a new connection. Writes must not retry: if the
  # connection broke after Postgres ran the INSERT, a retry would save it twice.
  def with(retry_once: false)
    asked = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    @pool.with do |conn|
      @on_wait.call(Process.clock_gettime(Process::CLOCK_MONOTONIC) - asked)
      attempts = 0
      begin
        attempts += 1
        revive(conn)
        back_to_a_standby(conn) if @prefer_standby
        yield conn
      rescue PG::QueryCanceled => e # statement_timeout: Postgres gave up waiting
        # The database is too slow or blocked right now: temporary, like being down.
        # No retry: the next try would most likely wait just as long.
        raise Unavailable, e.message
      rescue PG::Error => e
        raise unless broken?(conn) # a bad query, not a broken connection
        retry if retry_once && attempts == 1
        raise Unavailable, e.message
      end
    end
  rescue PG::ConnectionBad => e # the pool couldn't open a new connection
    raise Unavailable, e.message
  end

  private

  # check_socket reads whatever the server sent while the connection sat idle,
  # without a round trip to the server (about 0.4 µs). If the server closed the
  # connection, it raises, and we reconnect before anyone uses it.
  def revive(conn)
    conn.check_socket
  rescue PG::ConnectionBad
    conn.reset # raises PG::ConnectionBad if the database is still down
  end

  # Postgres 14 and later tell every open connection when their server is promoted:
  # the in_hot_standby parameter turns "off" (after the connection's next query).
  # Then reconnect: with prefer-standby, libpq finds a standby if one is up. If none
  # is, the connection lands on the primary again and waits RECHECK seconds before
  # it looks again, so it doesn't reconnect on every use. If the reconnect fails,
  # #with treats it like any broken connection.
  def back_to_a_standby(conn)
    return unless conn.parameter_status("in_hot_standby") == "off"

    now = @clock.call
    @looked_lock.synchronize do
      last = @looked_at[conn]
      return if last && now - last < @recheck

      @looked_at[conn] = now
    end
    conn.reset
  end

  # A failed reset leaves the connection "finished", and then even #status raises
  # ("connection is closed"), so ask finished? first. The next reset revives it.
  def broken?(conn) = conn.finished? || conn.status == PG::CONNECTION_BAD
end
