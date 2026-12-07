# Adds click events from the Redis Stream up into Postgres, one batch at a time.
# Run by bin/click_worker; ClickRecorder puts the events on the stream.
#
#   1. Read up to `batch` events as this consumer of the group (XREADGROUP)
#   2. Add them up: one row per code, with the time of its newest click
#   3. One statement: add every row to click_counts (an upsert)
#   4. Acknowledge and delete those events (XACKDEL, one atomic command)
#   5. If the batch wasn't full, wait `linger` seconds so more events gather
#
# At least once, not exactly once. Events read but not yet acknowledged stay on
# this consumer's pending list. If step 3 fails, the next run reads them again,
# which is right. If the worker dies between 3 and 4, the next run counts them a
# second time. A restarted worker reads its pending list before anything new, so
# the consumer name must stay the same across restarts.
require "pg"
require "redis-client"
require_relative "pg_pool"

class ClickCounter
  STREAM = "clicks"
  GROUP = "counter"

  # Arrays in, one row per code out. ON CONFLICT adds to an existing count.
  UPSERT = <<~SQL.freeze
    INSERT INTO click_counts (code, clicks, last_click_at)
    SELECT code, clicks, to_timestamp(newest_ms / 1000.0)
    FROM unnest($1::varchar[], $2::bigint[], $3::bigint[]) AS batch(code, clicks, newest_ms)
    ON CONFLICT (code) DO UPDATE
      SET clicks = click_counts.clicks + EXCLUDED.clicks,
          last_click_at = GREATEST(click_counts.last_click_at, EXCLUDED.last_click_at)
  SQL

  # redis:    the queue Redis: `call` and `blocking_call` (a RedisClient)
  # db:       a PgPool for the primary
  # consumer: this worker's name in the group; keep it the same across restarts
  # block:    seconds to wait for new events before returning 0
  # linger:   seconds to wait after a batch that wasn't full, so the next one is
  #           bigger (Kafka calls this linger.ms). Fewer Postgres commits, and
  #           counts that trail the clicks by up to this long. 0: don't wait.
  # on_batch: called with events:, rows:, seconds: after each batch, for metrics
  # on_commit: called with the batch's event count after the upsert commits and
  #           before the ack: where the crash-mid-batch experiment crashes the worker
  # log:      called with a line when clicks were lost with the stream
  def initialize(redis:, db:, consumer:, batch: 1000, block: 1.0, linger: 0, on_batch: ->(**) {},
                 on_commit: ->(_) {}, log: ->(message) { warn(message) },
                 clock: -> { Process.clock_gettime(Process::CLOCK_MONOTONIC) },
                 sleeper: ->(seconds) { sleep(seconds) })
    @redis = redis
    @db = db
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
    entries = []
    if @recovering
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

  def count(entries)
    clicks = Hash.new(0)
    newest = {}
    entries.each do |id, fields|
      code = fields&.each_slice(2)&.to_h&.fetch("code", nil)
      next unless code # deleted from the stream before we counted it

      clicks[code] += 1
      ms = Integer(id.split("-").first) # a stream ID starts with its time in ms
      newest[code] = ms if ms > newest.fetch(code, 0)
    end

    # Sorted: every worker locks rows in the same order, so two can't deadlock.
    codes = clicks.keys.sort
    started = @clock.call
    unless codes.empty?
      @db.with do |conn| # no retry: running it twice would count the batch twice
        conn.exec_params(UPSERT, [codes, codes.map { clicks[_1] }, codes.map { newest[_1] }].map { @encoder.encode(_1) })
      end
    end
    events = clicks.values.sum
    @on_commit.call(events)
    ids = entries.map(&:first)
    @redis.call("XACKDEL", STREAM, GROUP, "IDS", ids.size.to_s, *ids)

    @on_batch.call(events: events, rows: codes.size, seconds: @clock.call - started)
    events
  end
end
