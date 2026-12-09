require_relative "app"
require_relative "lib/metrics"
require "prometheus/middleware/exporter"

# Requests pass through these from top to bottom.
use Metrics::RefreshOnScrape, pool_stats: -> { Shortener.settings.store.pool_stats }
use Prometheus::Middleware::Exporter   # answers GET /metrics; everything else passes on
use Metrics::RequestTracker            # times every request that reaches the app

run Shortener
