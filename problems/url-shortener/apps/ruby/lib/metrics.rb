require "prometheus/client"

# Metrics every implementation exposes on GET /metrics (see CONTRACT.md), so one
# Grafana dashboard can compare languages side by side.
module Metrics
  REGISTRY = Prometheus::Client.registry

  # Our redirects take about 0.5 ms, so the default buckets (starting at 5 ms)
  # would put every request in the first bucket. These start at 0.25 ms.
  LATENCY_BUCKETS = [0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5].freeze

  REQUESTS = REGISTRY.counter(
    :http_requests_total,
    docstring: "HTTP requests handled, by route pattern and status code",
    labels: [:route, :status]
  )
  DURATION = REGISTRY.histogram(
    :http_request_duration_seconds,
    docstring: "Time from the app receiving a request to it returning a response",
    labels: [:route],
    buckets: LATENCY_BUCKETS
  )
  CPU = REGISTRY.counter(
    :process_cpu_seconds_total,
    docstring: "CPU time this process has used; rate() of it = cores busy"
  )
  CACHE_LOOKUPS = REGISTRY.counter(
    :cache_lookups_total,
    docstring: "Redis lookups for GET /:code: hit, negative_hit (cached 'not found') or miss",
    labels: [:result]
  )
  CACHE_WRITES = REGISTRY.counter(
    :cache_writes_total,
    docstring: "Redis writes after a miss: stored, refused (Redis answered with an error, e.g. out of memory) or unavailable (Redis down)",
    labels: [:result]
  )
  CLICKS = REGISTRY.counter(
    :clicks_total,
    docstring: "Redirects recorded as click events: queued, refused (the queue Redis answered with an error, usually full) or unavailable (queue Redis down)",
    labels: [:result]
  )
  RATE_LIMIT_CHECKS = REGISTRY.counter(
    :rate_limit_checks_total,
    docstring: "Rate limit checks for POST /shorten: allowed, limited, or unavailable (Redis down, not limiting)",
    labels: [:result]
  )
  CODE_COUNTER_CALLS = REGISTRY.counter(
    :code_counter_calls_total,
    docstring: "Round trips to a shared id counter in Postgres to make codes: one per link (sequence), " \
               "per 1,000 links (ranges), per process (snowflake), none (random)",
    labels: [:strategy]
  )
  CODE_COLLISIONS = REGISTRY.counter(
    :code_collisions_total,
    docstring: "Random codes that were already taken; each costs another INSERT",
    labels: [:strategy]
  )
  POOL_SIZE = REGISTRY.gauge(:db_pool_size, docstring: "Database connections in the pool",
                             labels: [:pool])
  POOL_IN_USE = REGISTRY.gauge(:db_pool_in_use, docstring: "Database connections checked out right now",
                               labels: [:pool])
  # Waiting for a free connection. A free one takes microseconds, so the buckets
  # start at 10 µs; the pool gives up at 5 s.
  POOL_WAIT = REGISTRY.histogram(
    :db_pool_wait_seconds,
    docstring: "Time a request waited for a free database connection",
    labels: [:pool],
    buckets: [0.00001, 0.0001, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]
  )

  # Start the outcomes we expect at 0. A series that first appears at 1 has no
  # earlier sample, so rate() and increase() can't count that first request, and
  # the first 503s after a deploy would be missing from the graphs.
  { "GET /:code" => %w[302 404 500 503], "GET /:code/stats" => %w[200 404 500 503],
    "POST /shorten" => %w[201 400 429 500 503] }.each do |route, statuses|
    statuses.each { |status| REQUESTS.init_label_set(route: route, status: status) }
  end
  %w[hit negative_hit miss unavailable].each { |result| CACHE_LOOKUPS.init_label_set(result: result) }
  %w[stored refused unavailable].each { |result| CACHE_WRITES.init_label_set(result: result) }
  %w[queued refused unavailable].each { |result| CLICKS.init_label_set(result: result) }
  %w[allowed limited unavailable].each { |result| RATE_LIMIT_CHECKS.init_label_set(result: result) }

  # Records every request under its route PATTERN ("GET /:code"), never its real
  # path: 100k codes as labels would create 100k time series and swamp Prometheus.
  class RequestTracker
    def initialize(app)
      @app = app
    end

    def call(env)
      started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      status, headers, body = @app.call(env)
      route = env["sinatra.route"] || "unmatched"
      DURATION.observe(Process.clock_gettime(Process::CLOCK_MONOTONIC) - started, labels: { route: route })
      REQUESTS.increment(labels: { route: route, status: status.to_s })
      [status, headers, body]
    end
  end

  # Some values only need reading when Prometheus asks, not on every request.
  # This runs just before the exporter answers GET /metrics.
  class RefreshOnScrape
    def initialize(app, pool_stats:)
      @app = app
      @pool_stats = pool_stats
      @last_cpu = 0.0
      @lock = Mutex.new # two scrapes at once must not count the same CPU time twice
    end

    def call(env)
      refresh if env["PATH_INFO"] == "/metrics"
      @app.call(env)
    end

    private

    def refresh
      @lock.synchronize do
        cpu = Process.clock_gettime(Process::CLOCK_PROCESS_CPUTIME_ID)
        CPU.increment(by: cpu - @last_cpu)
        @last_cpu = cpu
      end

      @pool_stats.call.each do |pool, stats| # pool: :primary or :replica
        POOL_SIZE.set(stats[:size], labels: { pool: pool.to_s })
        POOL_IN_USE.set(stats[:size] - stats[:available], labels: { pool: pool.to_s })
      end
    end
  end
end
