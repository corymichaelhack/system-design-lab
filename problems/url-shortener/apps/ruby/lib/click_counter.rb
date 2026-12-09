# Adds click events from the Redis Stream up into Postgres, one batch at a time.
# Run by bin/click_worker; ClickRecorder puts the events on the stream.
#
#   1. Read up to `batch` events as this consumer of the group (XREADGROUP)
#   2. Add them up: one row per code, with the time of its newest click
#   3. One statement: add every row to click_counts (an upsert), and record in
#      click_progress the ID of the last event this consumer has counted
#   4. Acknowledge and delete those events (XACKDEL, one atomic command)
#   5. If the batch wasn't full, wait `linger` seconds so more events gather
#
# Exactly once, for one consumer. Events read but not yet acknowledged stay on this
# consumer's pending list, and a restarted worker reads that list before anything
# new, so the consumer name must stay the same across restarts. If step 3 failed,
# those events are counted now. If the worker died between 3 and 4, click_progress
# already holds their IDs: they're acknowledged without being counted again.
#
# This relies on each consumer getting its events in ID order, which XREADGROUP
# does. Events moved from one consumer to another (XCLAIM, XAUTOCLAIM) would have
# to be checked against the progress of the consumer that first read them.
#
# Sharded (DB_SHARDS), a code's counts live on the shard that holds its link, so a
# batch becomes one statement per shard, and each shard keeps its own
# click_progress. No transaction spans two databases: if shard-0 commits and
# shard-1 fails, the retry finds shard-0's events counted already and counts only
# shard-1's. Every shard waits for the slowest: one stream, so with one shard down
# no batch is acknowledged, and counting stops on every shard until it's back.
require "pg"
require "redis-client"
require_relative "pg_pool"

class ClickCounter
  STREAM = "clicks"
  GROUP = "counter"

  # Arrays in, one row per code out. ON CONFLICT adds to an existing count. One
  # statement, so the counts and the progress are committed together or not at all.
  COUNT = <<~SQL.freeze
    WITH counted AS (
      INSERT INTO click_counts (code, clicks, last_click_at)
      SELECT code, clicks, to_timestamp(newest_ms / 1000.0)
      FROM unnest($1::varchar[], $2::bigint[], $3::bigint[]) AS batch(code, clicks, newest_ms)
      ON CONFLICT (code) DO UPDATE
        SET clicks = click_counts.clicks + EXCLUDED.clicks,
            last_click_at = GREATEST(click_counts.last_click_at, EXCLUDED.last_click_at)
    )
    INSERT INTO click_progress (consumer, last_ms, last_seq) VALUES ($4, $5, $6)
    ON CONFLICT (consumer) DO UPDATE SET last_ms = EXCLUDED.last_ms, last_seq = EXCLUDED.last_seq
  SQL

  PROGRESS = "SELECT last_ms, last_seq FROM click_progress WHERE consumer = $1"

  # redis:    the queue Redis: `call` and `blocking_call` (a RedisClient)
  # db:       a PgPool for the primary, or, sharded:
  # shards:   { "shard-0" => PgPool, ... } and router: shard_for(code) gives a name
  # consumer: this worker's name in the group; keep it the same across restarts
  # block:    seconds to wait for new events before returning 0
  # linger:   seconds to wait after a batch that wasn't full, so the next one is
  #           bigger (Kafka calls this linger.ms). Fewer Postgres commits, and
  #           counts that trail the clicks by up to this long. 0: don't wait.
  # on_batch: called with events:, rows:, seconds: after each batch, for metrics
  # on_commit: called with the batch's event count after the upsert commits and
  #           before the ack: where the crash-mid-batch experiment crashes the worker
  # log:      called with a line when clicks were lost with the stream, or when
  #           pending events turn out to be counted already
  # paused:   true while shards move: read nothing and leave the clicks in the
  #           stream, so copying a code's counts can't race a new count; checked
  #           again after `block` seconds
  def initialize(redis:, consumer:, db: nil, shards: nil, router: nil, batch: 1000, block: 1.0, linger: 0,
                 on_batch: ->(**) {}, on_commit: ->(_) {}, log: ->(message) { warn(message) }, paused: -> { false },
                 clock: -> { Process.clock_gettime(Process::CLOCK_MONOTONIC) },
                 sleeper: ->(seconds) { sleep(seconds) })
    raise ArgumentError, "give db: or shards: with router:" unless db || (shards && router)

    @redis = redis
    @shards = shards || { "db" => db }
    @router = router
    @consumer = consumer
    @batch = batch
    @block = block
    @linger = linger
    @on_batch = on_batch
    @on_commit = on_commit
    @log = log
    @clock = clock
    @sleeper = sleeper
    @encoder = PG::TextEncoder::Array.new
    @paused = paused
    @was_paused = false
    @recovering = true # first, anything a crashed predecessor left pending
  end

  def setup
    @redis.call("XGROUP", "CREATE", STREAM, GROUP, "0", "MKSTREAM")
  rescue RedisClient::CommandError => e
    raise unless e.message.include?("BUSYGROUP") # the group exists already: fine
  end

  # Counts one batch. Returns how many click events it counted (0: none waiting).
  # Raises if Postgres or Redis fails; the batch is then read again next time.
  def run_once
    if @paused.call
      @log.call("clicks: paused while shards move; clicks wait in the stream") unless @was_paused
      @was_paused = true
      @sleeper.call(@block)
      return 0
    end
    if @was_paused
      @log.call("clicks: resumed")
      @was_paused = false
      @recovering = true # the layout changed: read each shard's progress again
    end

    entries = []
    if @recovering
      # From Postgres, not memory: it knows what the last commit did, even one whose
      # reply never arrived, and it survives a crash. One position per shard.
      @counted_up_to = @shards.transform_values { |db| counted_up_to(db) }
      entries = read("0")
      @recovering = false if entries.empty?
    end
    entries = read(">") if entries.empty?
    return 0 if entries.empty?

    begin
      events = count(entries)
    rescue StandardError
      @recovering = true
      raise
    end
    # A worker faster than the clicks reads them one or two at a time and commits
    # almost once per click. So after a batch that wasn't full, let more gather.
    # A full batch means a backlog: read again right away.
    @sleeper.call(@linger) if @linger.positive? && entries.size < @batch
    events
  end

  private

  def read(from)
    args = ["XREADGROUP", "GROUP", GROUP, @consumer, "COUNT", @batch.to_s]
    reply =
      if from == ">" # new events: wait up to `block` seconds for some to arrive
        @redis.blocking_call(@block + 1, *args, "BLOCK", (@block * 1000).round.to_s, "STREAMS", STREAM, from)
      else
        @redis.call(*args, "STREAMS", STREAM, from)
      end
    reply ? reply.fetch(STREAM, []) : []
  rescue RedisClient::CommandError => e
    # The stream and the group are gone: Redis restarted with nothing on disk.
    # Whatever was on it is lost; create them again and carry on.
    raise unless e.message.start_with?("NOGROUP") && !(retried ||= false)

    retried = true
    @log.call("clicks: the stream and its group are gone (Redis restarted with nothing on disk?); " \
              "creating them again. Clicks that were waiting on it are lost.")
    setup
    retry
  end

  def counted_up_to(db)
    row = db.with { |conn| conn.exec_params(PROGRESS, [@consumer]).first }
    row && [Integer(row["last_ms"]), Integer(row["last_seq"])]
  end

  def shard_for(code) = @router ? @router.shard_for(code) : @shards.keys.first

  # A stream ID is "<ms>-<seq>": its time in ms, then a sequence number within that ms.
  def parse(id) = id.split("-").map { Integer(_1) }

  def count(entries)
    clicks = Hash.new(0)
    newest = {}
    last = {} # shard => the position of its last event in this batch
    done = 0
    entries.each do |id, fields|
      code = fields&.each_slice(2)&.to_h&.fetch("code", nil)
      next unless code # deleted from the stream before we counted it

      shard = shard_for(code)
      position = parse(id)
      upto = @counted_up_to[shard]
      next done += 1 if upto && (position <=> upto) <= 0 # this shard has it already

      clicks[code] += 1
      newest[code] = position[0] if position[0] > newest.fetch(code, 0)
      last[shard] = [last[shard], position].compact.max
    end
    if done.positive?
      @log.call("clicks: #{done} events were counted before a crash but not acknowledged; " \
                "acknowledging them without counting them again")
    end

    started = @clock.call
    # Shards in name order, codes sorted: every worker locks rows in the same order,
    # so two can't deadlock.
    clicks.keys.group_by { shard_for(_1) }.sort.each do |shard, codes|
      codes.sort!
      @shards.fetch(shard).with do |conn| # no retry: running it twice would count the batch twice
        conn.exec_params(COUNT, [codes, codes.map { clicks[_1] }, codes.map { newest[_1] }].map { @encoder.encode(_1) } +
                                [@consumer, *last[shard]])
      end
      @counted_up_to[shard] = last[shard]
    end
    events = clicks.values.sum
    @on_commit.call(events)
    ids = entries.map(&:first)
    @redis.call("XACKDEL", STREAM, GROUP, "IDS", ids.size.to_s, *ids)

    @on_batch.call(events: events, rows: clicks.size, seconds: @clock.call - started)
    events
  end
end
