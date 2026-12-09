require "minitest/autorun"
require_relative "../lib/click_recorder"

# A stand-in for the queue Redis. `down = true` fails every call the way redis-client
# does when it can't connect; `full = true` refuses every XADD the way Redis does when
# it reaches maxmemory with the noeviction policy.
class FakeQueueRedis
  attr_reader :events, :calls
  attr_accessor :down, :full

  def initialize
    @events = []
    @calls = 0
  end

  def call(command, stream, id, *fields)
    @calls += 1
    raise RedisClient::CannotConnectError, "getaddrinfo: Name or service not known" if down
    raise RedisClient::OutOfMemoryError, "OOM command not allowed when used memory > 'maxmemory'." if full
    raise "unexpected #{command}" unless command == "XADD" && id == "*"

    @events << [stream, fields.each_slice(2).to_h]
    "1-#{@events.size}"
  end
end

class ClickRecorderTest < Minitest::Test
  def setup
    @redis = FakeQueueRedis.new
    @results = []
    @logs = []
    @now = 0.0
  end

  def recorder
    ClickRecorder.new(redis: @redis,
                      breaker: CircuitBreaker.new(threshold: 3, cooldown: 5, clock: -> { @now }),
                      on_record: ->(result) { @results << result },
                      log: ->(message) { @logs << message })
  end

  def test_each_click_becomes_one_event_on_the_stream
    clicks = recorder
    clicks.record("abc123")
    clicks.record("abc123")

    assert_equal [["clicks", { "code" => "abc123" }]] * 2, @redis.events
    assert_equal %i[queued queued], @results
  end

  def test_a_full_queue_refuses_clicks_and_each_refusal_is_counted
    @redis.full = true
    clicks = recorder

    5.times { clicks.record("abc123") }

    assert_equal [:refused] * 5, @results
    assert_equal 5, @redis.calls, "a refusal is a fast answer, so it doesn't open the circuit"
  end

  def test_a_down_queue_is_skipped_for_the_cooldown_after_three_failures
    @redis.down = true
    clicks = recorder

    5.times { clicks.record("abc123") }

    assert_equal [:unavailable] * 5, @results
    assert_equal 3, @redis.calls, "clicks 4 and 5 should skip Redis entirely"
    assert_equal 1, @logs.size, "log once when the circuit opens, not once per click"
  end

  def test_clicks_are_queued_again_once_the_queue_is_back
    @redis.down = true
    clicks = recorder
    3.times { clicks.record("abc123") }

    @redis.down = false
    @now += 5
    clicks.record("abc123")

    assert_equal %i[unavailable unavailable unavailable queued], @results
    assert_equal 2, @logs.size, "one line when it opens, one when it closes"
  end
end
