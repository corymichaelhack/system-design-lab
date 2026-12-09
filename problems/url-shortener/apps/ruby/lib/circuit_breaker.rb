# Stops calling a dependency that keeps failing, so every request doesn't pay for
# a failed call (up to REDIS_TIMEOUT if the host hangs or is slow) before falling back.
#
#   closed     calls go through; count consecutive failures
#   open       after `threshold` failures in a row: skip calls for `cooldown` seconds
#   half-open  cooldown over: let calls try again. One success closes the circuit;
#              a failure opens it for another cooldown.
#
# Shared by all Puma threads in the process, hence the Mutex.
class CircuitBreaker
  def initialize(threshold:, cooldown:, clock: -> { Process.clock_gettime(Process::CLOCK_MONOTONIC) })
    @threshold = threshold
    @cooldown = cooldown
    @clock = clock
    @failures = 0
    @opened_at = nil
    @lock = Mutex.new
  end

  # true if a call may go through: the circuit is closed, or the cooldown is over.
  def allow?
    @lock.synchronize { @opened_at.nil? || @clock.call - @opened_at >= @cooldown }
  end

  # Returns true if this success closed an open circuit.
  def success!
    @lock.synchronize do
      was_open = !@opened_at.nil?
      @failures = 0
      @opened_at = nil
      was_open
    end
  end

  # Returns true if this failure opened a closed circuit.
  def failure!
    @lock.synchronize do
      @failures += 1
      next false if @failures < @threshold

      was_closed = @opened_at.nil?
      @opened_at = @clock.call # also restarts the cooldown after a failed trial call
      was_closed
    end
  end
end
