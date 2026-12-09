require "minitest/autorun"
require_relative "../lib/snowflake"

class SnowflakeTest < Minitest::Test
  T = Snowflake::EPOCH_MS + 1_000_000 # some millisecond after the epoch

  # A clock that reads the given times in turn, then stays on the last one.
  def clock(*times)
    -> { times.size > 1 ? times.shift : times.first }
  end

  def test_an_id_holds_the_time_the_worker_and_a_counter
    id = Snowflake.new(worker_id: 7, clock: clock(T)).next_id

    assert_equal({ ms: T, worker_id: 7, counter: 0 }, Snowflake.parse(id))
  end

  def test_ids_in_the_same_millisecond_count_up
    snowflake = Snowflake.new(worker_id: 1, clock: clock(T, T, T, T + 1))
    counters = 4.times.map { Snowflake.parse(snowflake.next_id).values_at(:ms, :counter) }

    assert_equal [[T, 0], [T, 1], [T, 2], [T + 1, 0]], counters
  end

  def test_ids_are_ordered_by_time_across_workers
    early = Snowflake.new(worker_id: 1023, clock: clock(T)).next_id
    late = Snowflake.new(worker_id: 0, clock: clock(T + 1)).next_id

    assert_operator early, :<, late
  end

  def test_two_workers_in_the_same_millisecond_never_collide
    a = Snowflake.new(worker_id: 1, clock: clock(T))
    b = Snowflake.new(worker_id: 2, clock: clock(T))

    refute_equal a.next_id, b.next_id
  end

  def test_after_4096_ids_in_one_millisecond_it_waits_for_the_next
    times = [T] * 4097 + [T + 1] # the 4,097th id reads T, waits, then reads T + 1
    snowflake = Snowflake.new(worker_id: 1, clock: -> { times.size > 1 ? times.shift : times.first })
    ids = 4097.times.map { snowflake.next_id }

    assert_equal ids.uniq.size, ids.size
    assert_equal({ ms: T + 1, worker_id: 1, counter: 0 }, Snowflake.parse(ids.last))
  end

  def test_a_small_step_back_in_time_is_waited_out
    # The clock steps back 3 ms (an NTP correction): wait until it reaches T again.
    snowflake = Snowflake.new(worker_id: 1, clock: clock(T, T - 3, T - 2, T - 1, T, T))
    first = snowflake.next_id
    second = snowflake.next_id

    assert_operator second, :>, first
    assert_equal({ ms: T, worker_id: 1, counter: 1 }, Snowflake.parse(second))
  end

  def test_a_big_step_back_in_time_is_refused
    snowflake = Snowflake.new(worker_id: 1, clock: clock(T, T - 1000))
    snowflake.next_id

    error = assert_raises(Snowflake::ClockMovedBackwards) { snowflake.next_id }
    assert_match "1000 ms", error.message
  end

  def test_worker_ids_must_fit_in_10_bits
    assert_raises(ArgumentError) { Snowflake.new(worker_id: 1024) }
    assert_raises(ArgumentError) { Snowflake.new(worker_id: -1) }
  end

  def test_real_ids_are_unique_across_threads
    snowflake = Snowflake.new(worker_id: 3)
    ids = 4.times.map { Thread.new { 5000.times.map { snowflake.next_id } } }.flat_map(&:value)

    assert_equal 20_000, ids.uniq.size
  end
end
