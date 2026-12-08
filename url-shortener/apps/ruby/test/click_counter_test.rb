require "minitest/autorun"
require_relative "../lib/click_counter"

# A stand-in for the queue Redis with just enough of Redis Streams for one consumer
# group: events, what each consumer has read but not acknowledged ("pending"), and
# XACKDEL. Replies have the shapes redis-client returns (checked against Redis 8.12).
class FakeStreamRedis
  attr_reader :acked
  attr_accessor :fail_next_ack

  def initialize
    @events = [] # [id, fields]; fields nil once deleted
    @last_delivered = 0 # the group's last-delivered-id, as milliseconds
    @pending = {} # consumer => ids read but not acknowledged
    @groups = []
    @acked = []
    @clock = 1_800_000_000_000
  end

  def add(code, ms: @clock += 1)
    @events << ["#{ms}-0", ["code", code]]
  end

  def delete(id) = @events.find { |e| e[0] == id }[1] = nil

  # What a Redis restart with nothing saved on disk does: the stream and the group are gone.
  def restart_empty
    @events, @pending, @groups, @last_delivered = [], {}, [], 0
  end

  def call(command, *args)
    case command
    when "XGROUP" # XGROUP CREATE stream group 0 MKSTREAM
      raise RedisClient::CommandError, "BUSYGROUP Consumer Group name already exists" if @groups.include?(args[2])

      @groups << args[2]
      "OK"
    when "XREADGROUP" then read(args)
    when "XACKDEL" # XACKDEL stream group IDS n id...
      raise RedisClient::ReadTimeoutError, "Waited 1.0 seconds" if fail_next_ack && !(self.fail_next_ack = false)

      ids = args[4..]
      @pending.each_value { |list| list.reject! { |id| ids.include?(id) } }
      @events.reject! { |id, _| ids.include?(id) }
      @acked.concat(ids)
      ids.map { 1 }
    else raise "unexpected #{command}"
    end
  end

  def blocking_call(_timeout, *command) = call(*command)

  private

  # XREADGROUP GROUP g consumer COUNT n [BLOCK ms] STREAMS stream id
  def read(args)
    raise RedisClient::CommandError, "NOGROUP No such key 'clicks' or consumer group 'counter'" unless @groups.include?(args[1])

    consumer = args[2]
    count = Integer(args[args.index("COUNT") + 1])
    from = args.last
    pending = (@pending[consumer] ||= [])
    entries =
      if from == ">"
        fresh = @events.select { |id, _| ms(id) > @last_delivered }.first(count)
        @last_delivered = ms(fresh.last[0]) unless fresh.empty?
        pending.concat(fresh.map(&:first))
        fresh
      else # "0": this consumer's pending entries, deleted ones as [id, nil]
        pending.first(count).map { |id| @events.find { |e| e[0] == id } || [id, nil] }
      end
    entries.empty? && from == ">" ? nil : { "clicks" => entries.map(&:dup) }
  end

  def ms(id) = Integer(id.split("-").first)
end

# A stand-in for PgPool that records each upsert, its arrays decoded, and how far
# each consumer has counted. Both are written by one statement, so both or neither.
class FakeClickDb
  attr_reader :upserts, :progress
  attr_accessor :down

  def initialize
    @upserts = []
    @progress = {} # consumer => [ms, seq] of the last event counted
  end

  def with(retry_once: false)
    raise "a click upsert must never be retried" if retry_once
    raise PgPool::Unavailable, 'could not translate host name "db" to address' if down

    yield self
  end

  def exec_params(sql, params)
    if sql.start_with?("SELECT") # how far this consumer has counted
      raise "unexpected SQL" unless sql.include?("FROM click_progress")

      found = @progress[params[0]]
      return found ? [{ "last_ms" => found[0].to_s, "last_seq" => found[1].to_s }] : []
    end
    raise "unexpected SQL" unless sql.include?("INSERT INTO click_counts") && sql.include?("INSERT INTO click_progress")

    decoder = PG::TextDecoder::Array.new
    codes, clicks, newest = params[0, 3].map { |p| decoder.decode(p) }
    @upserts << codes.zip(clicks.map(&:to_i), newest.map(&:to_i))
    @progress[params[3]] = [Integer(params[4]), Integer(params[5])]
  end
end

class ClickCounterTest < Minitest::Test
  def setup
    @redis = FakeStreamRedis.new
    @db = FakeClickDb.new
    @batches = []
  end

  # A counter past its startup recovery, so its next run reads new events (and a
  # Postgres failure then happens at the upsert, after the read).
  def running_counter(**options) = counter(**options).tap(&:run_once)

  def counter(batch: 1000, linger: 0, on_commit: ->(_) {})
    @sleeps = []
    @logs = []
    ClickCounter.new(redis: @redis, db: @db, consumer: "counter-1", batch: batch, linger: linger,
                     sleeper: ->(seconds) { @sleeps << seconds }, on_commit: on_commit,
                     log: ->(message) { @logs << message },
                     on_batch: ->(**stats) { @batches << stats }).tap(&:setup)
  end

  # The crash-mid-batch experiment crashes the worker here, so it must be exactly
  # between the two: counts committed, events not yet acknowledged.
  def test_on_commit_runs_after_the_upsert_and_before_the_ack
    3.times { @redis.add("aaa") }
    seen = []

    counter(on_commit: ->(events) { seen << [events, @db.upserts.size, @redis.acked.size] }).run_once

    assert_equal [[3, 1, 0]], seen, "3 events, 1 upsert committed, 0 acknowledged"
  end

  # A worker faster than the clicks would read them one or two at a time and commit
  # to Postgres almost once per click, so a batch that isn't full waits for more.
  def test_after_a_batch_that_is_not_full_the_worker_waits_for_more_events
    2.times { @redis.add("aaa") }
    clicks = counter(linger: 0.5)

    clicks.run_once

    assert_equal [0.5], @sleeps
  end

  def test_after_a_full_batch_the_worker_reads_again_right_away
    5.times { @redis.add("aaa") }
    clicks = counter(batch: 2, linger: 0.5)

    clicks.run_once
    clicks.run_once

    assert_empty @sleeps, "a full batch means a backlog: keep going"
    clicks.run_once
    assert_equal [0.5], @sleeps, "the last event alone: wait"
  end

  def test_with_nothing_waiting_the_worker_does_not_wait_again
    assert_equal 0, counter(linger: 0.5).run_once
    assert_empty @sleeps, "the blocking read has already waited"
  end

  def test_setup_creates_the_group_once
    counter
    counter # a restarted worker: the group already exists
  end

  def test_a_batch_becomes_one_upsert_with_one_row_per_code
    @redis.add("bbb", ms: 1_800_000_000_005)
    @redis.add("aaa", ms: 1_800_000_000_006)
    @redis.add("bbb", ms: 1_800_000_000_007)

    assert_equal 3, counter.run_once
    assert_equal [[["aaa", 1, 1_800_000_000_006], ["bbb", 2, 1_800_000_000_007]]], @db.upserts,
                 "codes sorted (the same lock order in every worker), newest click per code"
    assert_equal 3, @redis.acked.size
    assert_equal [{ events: 3, rows: 2 }], @batches.map { |b| b.slice(:events, :rows) }
  end

  def test_nothing_waiting_means_nothing_written
    assert_equal 0, counter.run_once
    assert_empty @db.upserts
  end

  def test_batches_hold_at_most_the_batch_size
    5.times { @redis.add("aaa") }
    clicks = counter(batch: 2)

    assert_equal [2, 2, 1, 0], Array.new(4) { clicks.run_once }
  end

  def test_with_postgres_down_nothing_is_acknowledged_and_the_batch_is_counted_once_it_is_back
    clicks = running_counter
    2.times { @redis.add("aaa") }
    @db.down = true
    assert_raises(PgPool::Unavailable) { clicks.run_once }
    assert_empty @redis.acked

    @db.down = false
    assert_equal 2, clicks.run_once, "the same two events, read again from this consumer's pending list"
    assert_equal [[["aaa", 2, 1_800_000_000_002]]], @db.upserts
  end

  def test_a_restarted_worker_first_counts_what_its_predecessor_left_pending
    crashed = running_counter
    2.times { @redis.add("aaa") }
    @db.down = true
    assert_raises(PgPool::Unavailable) { crashed.run_once }

    @db.down = false
    @redis.add("bbb")
    restarted = counter
    assert_equal 2, restarted.run_once, "same consumer name: the pending events come first"
    assert_equal 1, restarted.run_once
  end

  def test_each_upsert_records_how_far_this_consumer_has_counted
    @redis.add("aaa", ms: 1_800_000_000_005)
    @redis.add("bbb", ms: 1_800_000_000_009)

    counter.run_once

    assert_equal({ "counter-1" => [1_800_000_000_009, 0] }, @db.progress)
  end

  # Exactly once: the counts are committed, then the ack fails. The batch stays
  # pending, but Postgres knows it was counted, so it's acknowledged, not recounted.
  def test_a_failure_between_the_commit_and_the_ack_does_not_count_the_batch_twice
    2.times { @redis.add("aaa") }
    clicks = counter
    @redis.fail_next_ack = true
    assert_raises(RedisClient::ReadTimeoutError) { clicks.run_once }

    assert_equal 0, clicks.run_once, "nothing new counted"
    assert_equal 1, @db.upserts.size
    assert_equal 2, @redis.acked.size, "the two pending events are acknowledged"
  end

  def test_a_worker_restarted_after_a_crash_between_the_commit_and_the_ack_does_not_count_the_batch_twice
    2.times { @redis.add("aaa") }
    crashed = counter(on_commit: ->(_) { raise "crash" })
    assert_raises(RuntimeError) { crashed.run_once }
    @redis.add("bbb")

    restarted = counter
    restarted.run_once
    restarted.run_once

    assert_equal [[["aaa", 2, 1_800_000_000_002]], [["bbb", 1, 1_800_000_000_003]]], @db.upserts
    assert_equal 1, @logs.size, "say what was skipped"
    assert_match(/2 events/, @logs.first)
  end

  def test_after_redis_comes_back_empty_the_worker_creates_the_group_again
    clicks = counter
    @redis.restart_empty
    @redis.add("aaa")

    assert_equal 1, clicks.run_once
    assert_equal 1, @logs.size, "clicks were lost with the stream: say so, once"
    assert_match(/lost/, @logs.first)
  end

  def test_events_deleted_before_they_were_counted_are_skipped_and_acknowledged
    clicks = running_counter
    2.times { @redis.add("aaa") }
    @db.down = true
    assert_raises(PgPool::Unavailable) { clicks.run_once }
    @redis.delete("1800000000001-0")

    @db.down = false
    assert_equal 1, clicks.run_once
    assert_equal 2, @redis.acked.size
  end

  # Two shards: codes before "n" on shard-0, the rest on shard-1. The counts for a
  # code live with its link, so each shard gets its own upsert.
  def sharded_counter
    @shards = { "shard-0" => FakeClickDb.new, "shard-1" => FakeClickDb.new }
    router = Object.new.tap { |r| def r.shard_for(code) = code < "n" ? "shard-0" : "shard-1" }
    @logs = []
    ClickCounter.new(redis: @redis, shards: @shards, router: router, consumer: "counter-1",
                     log: ->(message) { @logs << message }, sleeper: ->(_) {}).tap(&:setup)
  end

  def rows_on(shard) = @shards[shard].upserts.map { |rows| rows.map { _1.first(2) } }

  def test_with_shards_each_code_is_counted_on_the_shard_that_holds_it
    first = @redis.add("aaa")[-1][0]
    second = @redis.add("aaa")[-1][0]
    third = @redis.add("zzz")[-1][0]

    sharded_counter.run_once

    assert_equal [[["aaa", 2]]], rows_on("shard-0")
    assert_equal [[["zzz", 1]]], rows_on("shard-1")
    refute_equal first, second
    # Each shard records the last event it counted for this consumer.
    assert_equal({ "counter-1" => second.split("-").map(&:to_i) }, @shards["shard-0"].progress)
    assert_equal({ "counter-1" => third.split("-").map(&:to_i) }, @shards["shard-1"].progress)
  end

  # No transaction spans two databases: shard-0 commits, then shard-1 fails. Each
  # shard's progress says what it already has, so the retry counts only the rest.
  def test_when_one_shard_fails_the_other_shards_counts_are_not_added_twice
    counter = sharded_counter.tap(&:run_once) # past startup, which reads every shard's progress
    @redis.add("aaa")
    @redis.add("zzz")
    @shards["shard-1"].down = true

    assert_raises(PgPool::Unavailable) { counter.run_once }
    assert_equal [[["aaa", 1]]], rows_on("shard-0")
    assert_empty @redis.acked

    @shards["shard-1"].down = false
    counter.run_once

    assert_equal [[["aaa", 1]]], rows_on("shard-0"), "aaa was already counted on shard-0"
    assert_equal [[["zzz", 1]]], rows_on("shard-1")
    assert_equal 2, @redis.acked.size
  end

  # While shards move, the worker leaves the events in the stream: the copy can't
  # race a count, and the clicks wait for the new layout.
  def test_while_paused_the_worker_reads_nothing_and_counts_later
    paused = true
    clicks = ClickCounter.new(redis: @redis, db: @db, consumer: "counter-1", paused: -> { paused },
                              sleeper: ->(_) {}, log: ->(_) {}).tap(&:setup)
    2.times { @redis.add("aaa") }

    assert_equal 0, clicks.run_once
    assert_empty @db.upserts
    assert_empty @redis.acked

    paused = false
    assert_equal 2, clicks.run_once
  end
end

