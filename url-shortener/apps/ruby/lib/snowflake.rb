# Snowflake-style ids (Twitter, 2010): unique across processes without asking
# anyone, and ordered by time. 63 bits, so they fit a signed 64-bit BIGINT:
#
#   41 bits  milliseconds since EPOCH_MS   69 years
#   10 bits  worker id                     1,024 processes at once
#   12 bits  counter within the ms         4,096 ids per ms per worker
#
# Two processes with the same worker id can make the same id, so each one must
# get its own (Twitter used ZooKeeper; SnowflakeCodes takes one from Postgres).
# Thread-safe: Puma's threads share one per process.
class Snowflake
  EPOCH_MS = 1_767_225_600_000 # 2026-01-01T00:00:00Z
  WORKER_BITS = 10
  COUNTER_BITS = 12
  MAX_WORKER = (1 << WORKER_BITS) - 1
  MAX_COUNTER = (1 << COUNTER_BITS) - 1
  # How far the clock may step back (an NTP correction, say) and be waited out.
  # Further than this, refuse: waiting would hold every request for that long.
  MAX_BACKWARDS_MS = 10

  class ClockMovedBackwards < StandardError; end

  attr_reader :worker_id

  def initialize(worker_id:, clock: -> { Process.clock_gettime(Process::CLOCK_REALTIME, :millisecond) })
    raise ArgumentError, "worker_id must be 0..#{MAX_WORKER}" unless (0..MAX_WORKER).cover?(worker_id)

    @worker_id = worker_id
    @clock = clock
    @last_ms = -1
    @counter = 0
    @lock = Mutex.new
  end

  def next_id
    @lock.synchronize do
      now = @clock.call
      if now < @last_ms
        behind = @last_ms - now
        raise ClockMovedBackwards, "the clock moved back #{behind} ms" if behind > MAX_BACKWARDS_MS

        now = wait_until(@last_ms) # an id from the past could repeat one already made
      end

      if now == @last_ms
        @counter = (@counter + 1) & MAX_COUNTER
        now = wait_until(@last_ms + 1) if @counter.zero? # 4,096 this ms: wait for the next
      else
        @counter = 0
      end
      @last_ms = now
      ((now - EPOCH_MS) << (WORKER_BITS + COUNTER_BITS)) | (@worker_id << COUNTER_BITS) | @counter
    end
  end

  # An id's parts, for tests and for reading one.
  def self.parse(id)
    { ms: (id >> (WORKER_BITS + COUNTER_BITS)) + EPOCH_MS,
      worker_id: (id >> COUNTER_BITS) & MAX_WORKER,
      counter: id & MAX_COUNTER }
  end

  private

  def wait_until(ms)
    now = @clock.call
    while now < ms
      sleep 0.0001
      now = @clock.call
    end
    now
  end
end
