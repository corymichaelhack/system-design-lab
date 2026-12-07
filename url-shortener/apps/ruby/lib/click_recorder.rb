# Records each redirect as a click event on a Redis Stream. A separate worker
# (bin/click_worker, ClickCounter) adds the events up into Postgres in batches, so
# a redirect costs one fast Redis write instead of a database write.
#
# The stream lives on its own Redis ("queue"), not on the cache: the cache evicts
# keys when it's full and keeps nothing on disk, which is fine for cached links and
# loses clicks. The queue Redis refuses new writes when full (noeviction) and logs
# every write to disk once a second (AOF). See CONTRACT.md, Click tracking.
#
# A click is never worth failing a redirect for: if the queue is full or down, the
# click is dropped and counted in the metrics, and the redirect still happens.
require "redis-client"
require_relative "circuit_breaker"

class ClickRecorder
  STREAM = "clicks"

  # redis:     anything with `call(command, *args)`, e.g. a RedisClient pool
  # breaker:   skips Redis for a few seconds after repeated failures to reach it
  # on_record: called with :queued, :refused or :unavailable, for metrics
  # log:       called with a line when the circuit opens or closes
  def initialize(redis:, breaker: CircuitBreaker.new(threshold: 3, cooldown: 5),
                 on_record: ->(_) {}, log: ->(message) { warn(message) })
    @redis = redis
    @breaker = breaker
    @on_record = on_record
    @log = log
  end

  # Never raises for Redis errors.
  def record(code)
    return @on_record.call(:unavailable) unless @breaker.allow?

    @redis.call("XADD", STREAM, "*", "code", code)
    @log.call("clicks: queue Redis is back, recording clicks again") if @breaker.success!
    @on_record.call(:queued)
  rescue RedisClient::CommandError
    # Redis answered, quickly, with an error: usually full. That's not what the
    # circuit breaker is for (a Redis that hangs would add its timeout to every
    # redirect), so it doesn't count as a failure; the metric shows it instead.
    @on_record.call(:refused)
  rescue RedisClient::Error => e
    if @breaker.failure!
      @log.call("clicks: queue Redis unavailable (#{e.class}: #{e.message}); dropping clicks, retrying in a few seconds")
    end
    @on_record.call(:unavailable)
  end
end
