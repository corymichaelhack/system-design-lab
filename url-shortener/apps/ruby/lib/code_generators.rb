require "securerandom"
require_relative "base62"
require_relative "snowflake"

# How a new link gets its code. CODE_STRATEGY picks one; CONTRACT.md ("Code
# generation") has the trade-offs. Each strategy inserts the link through the
# primary connection it's given and returns the code.
#
# on_counter is called for each round trip to a shared counter in Postgres: the
# coordination a strategy needs, which a sharded database can't spread out.
# on_collision is called for each random code that was already taken.
module CodeGenerators
  STRATEGIES = %w[sequence ranges snowflake random].freeze

  def self.build(strategy, length: 7, on_counter: -> {}, on_collision: -> {})
    case strategy
    when "sequence" then SequenceCodes.new(on_counter: on_counter)
    when "ranges" then RangeCodes.new(on_counter: on_counter)
    when "snowflake" then SnowflakeCodes.new(on_counter: on_counter)
    when "random"
      # Under 6 characters would break the contract (codes are 6-16), and the
      # code space would fill fast: 62^5 is only 916 million codes.
      raise ArgumentError, "CODE_LENGTH must be 6..16, not #{length}" unless (6..16).cover?(length)

      RandomCodes.new(length: length, on_collision: on_collision)
    else
      raise ArgumentError, "CODE_STRATEGY must be one of #{STRATEGIES.join(', ')}, not #{strategy.inspect}"
    end
  end

  INSERT_WITH_ID = "INSERT INTO urls (id, code, long_url) VALUES ($1, $2, $3)".freeze

  # The code is base62 of the id, so every strategy that makes ids stores the same way.
  def self.store(conn, id, long_url)
    code = Base62.encode(id)
    conn.exec_params(INSERT_WITH_ID, [id, code, long_url])
    code
  end
end

# The default: base62 of the next value of one Postgres sequence. Short (6
# characters for the first 56 billion links) and never collides. But every link
# asks the one primary for its id, and codes come in order: anyone with one code
# can guess its neighbours.
class SequenceCodes
  def initialize(on_counter: -> {})
    @on_counter = on_counter
  end

  def insert(conn, long_url)
    @on_counter.call
    id = conn.exec("SELECT nextval('urls_id_seq')").getvalue(0, 0).to_i
    CodeGenerators.store(conn, id, long_url)
  end
end

# Ids reserved a block at a time and handed out from memory: one round trip to
# the counter per BLOCK links (the "ticket server" approach; Flickr's, and
# Hibernate's hi/lo). The cost: an instance that stops loses the rest of its
# block, and codes from different instances interleave out of order. Still
# guessable within a block.
class RangeCodes
  BLOCK = 1000 # the INCREMENT BY of url_id_blocks (db/init/005_code_generation.sql)

  def initialize(on_counter: -> {})
    @on_counter = on_counter
    @next = @last = nil # this process's block: @next..@last are still free
    @lock = Mutex.new
  end

  def insert(conn, long_url)
    CodeGenerators.store(conn, take(conn), long_url)
  end

  private

  def take(conn)
    @lock.synchronize do
      if @next.nil? || @next > @last
        @on_counter.call
        first = conn.exec("SELECT nextval('url_id_blocks')").getvalue(0, 0).to_i
        @next, @last = first, first + BLOCK - 1
      end
      id = @next
      @next += 1
      id
    end
  end
end

# Snowflake ids, made in the process: no round trip per link. Each process takes
# a worker id from a Postgres sequence on its first write, the only coordination.
# Ordered by time, but long: 10 base62 characters now, 11 from May 2032.
class SnowflakeCodes
  def initialize(on_counter: -> {}, clock: nil)
    @on_counter = on_counter
    @clock = clock
    @snowflake = nil
    @lock = Mutex.new
  end

  def insert(conn, long_url)
    CodeGenerators.store(conn, snowflake(conn).next_id, long_url)
  end

  def worker_id = @snowflake&.worker_id

  private

  # Wraps after 1,024 starts. A repeat is only a problem if an old process with
  # that worker id is still running, which 1,024 starts later it won't be here.
  def snowflake(conn)
    @lock.synchronize do
      @snowflake ||= begin
        @on_counter.call
        worker = conn.exec("SELECT nextval('snowflake_workers')").getvalue(0, 0).to_i % (Snowflake::MAX_WORKER + 1)
        @clock ? Snowflake.new(worker_id: worker, clock: @clock) : Snowflake.new(worker_id: worker)
      end
    end
  end
end

# A random code; the unique index on code catches the rare collision, and we try
# another. No counter at all, and with SecureRandom, nothing to guess from. A try
# collides with probability (links stored) / 62^length, so the space must stay
# mostly empty: 7 characters is 3.5 trillion codes, 0.03% full at a billion links.
class RandomCodes
  class NoFreeCode < StandardError; end

  def initialize(length:, attempts: 5, table: "urls", on_collision: -> {},
                 random: ->(n) { SecureRandom.alphanumeric(n) })
    @length = length
    @attempts = attempts
    @on_collision = on_collision
    @random = random # SecureRandom.alphanumeric draws from the same 62 characters as base62
    # On one database the row still gets an id from the table's own sequence, but
    # only as a row id. A shard's table has no id: the code is its key.
    @sql = "INSERT INTO #{table} (code, long_url) VALUES ($1, $2) ON CONFLICT (code) DO NOTHING RETURNING code"
  end

  def insert(conn, long_url) = attempt { |code| conn.exec_params(@sql, [code, long_url]).ntuples == 1 }

  # Hands new codes to the block until it stores one (returns true), and returns
  # that code. Sharded, the code decides the shard, so it must exist before the
  # insert; the block puts each code on its own shard (ShardedUrlStore).
  #
  # pick: if given, only codes it accepts are tried. While shards move, that's
  # codes that stay on one shard. A refused code was never inserted, so it counts
  # neither as an attempt nor as a collision.
  def attempt(pick: nil)
    @attempts.times do
      code = draw(pick)
      return code if yield(code)

      @on_collision.call # taken: nothing was inserted, so trying again is safe
    end
    raise NoFreeCode, "#{@attempts} random codes of #{@length} characters in a row were taken"
  end

  private

  def draw(pick)
    return @random.call(@length) unless pick

    1000.times do
      code = @random.call(@length)
      return code if pick.call(code)
    end
    raise NoFreeCode, "1,000 random codes in a row were refused"
  end
end
