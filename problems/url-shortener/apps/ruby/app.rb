require "sinatra/base"
require "json"
require "time"
require "uri"
require "redis-client"
require_relative "lib/url_store"
require_relative "lib/sharded_url_store"
require_relative "lib/shard_router"
require_relative "lib/cached_url_store"
require_relative "lib/rate_limiter"
require_relative "lib/click_recorder"
require_relative "lib/metrics"

class Shortener < Sinatra::Base
  MAX_URL_LENGTH = 2048
  CODE_FORMAT = /\A[0-9a-zA-Z]{1,16}\z/ # base62, and fits the VARCHAR(16) column

  configure do
    pool_size = Integer(ENV.fetch("DB_POOL", "5"))
    # Seconds a query may run before Postgres cancels it and the app answers 503;
    # 0 for no limit. Queries here take about 1 ms, so 0.2 s means something is
    # wrong, such as a lock. Without it, a blocked write holds its Puma thread for
    # as long as the lock lasts.
    statement_timeout = Float(ENV.fetch("DB_STATEMENT_TIMEOUT", "0.2"))
    statement_timeout = nil unless statement_timeout.positive?
    new_pool = lambda do |url, name, prefer_standby: false|
      PgPool.new(url, size: pool_size, statement_timeout: statement_timeout, prefer_standby: prefer_standby,
                      on_wait: ->(seconds) { Metrics::POOL_WAIT.observe(seconds, labels: { pool: name }) })
    end
    # DB_SHARDS: the links split across several databases by code (CONTRACT.md,
    # "Sharding"). Unset or 0: one database and its read replica.
    shards = ShardConfig.from_env(ENV)
    # How new links get their codes: sequence, ranges, snowflake or random
    # (CONTRACT.md, "Code generation"). CODE_LENGTH is for random codes. Unset:
    # sequence on one database; sharded, random, the only one with no shared counter.
    strategy = ENV.fetch("CODE_STRATEGY", "")
    strategy = shards ? "random" : "sequence" if strategy.empty?
    if shards && strategy != "random"
      raise ArgumentError, "DB_SHARDS needs CODE_STRATEGY=random, not #{strategy}: " \
                           "the others make every code from one shared counter"
    end
    Metrics::CODE_COUNTER_CALLS.init_label_set(strategy: strategy)
    Metrics::CODE_COLLISIONS.init_label_set(strategy: strategy)
    codes = CodeGenerators.build(
      strategy,
      length: Integer(ENV.fetch("CODE_LENGTH", "7")),
      on_counter: -> { Metrics::CODE_COUNTER_CALLS.increment(labels: { strategy: strategy }) },
      on_collision: -> { Metrics::CODE_COLLISIONS.increment(labels: { strategy: strategy }) }
    )
    store =
      if shards
        # The layout can change while the apps run: each instance reads
        # SHARD_LAYOUT_FILE again every second, so adding a shard needs no restart.
        layouts = ShardLayoutFile.new(shards, path: ENV.fetch("SHARD_LAYOUT_FILE", ""))
        layouts.watch
        # A pool for every listed shard (connections open on first use), DB_POOL
        # connections each, and no replicas.
        ShardedUrlStore.new(
          shards: shards.urls.to_h { |name, url| [name, UrlStore.new(primary: new_pool.call(url, name))] },
          layout: layouts, codes: codes
        )
      else
        primary = new_pool.call(ENV.fetch("DATABASE_URL"), "primary")
        # READ_REPLICA_ENABLED=false sends lookups to the primary, for comparisons.
        replica_url = ENV["DATABASE_REPLICA_URL"] if ENV.fetch("READ_REPLICA_ENABLED", "true") == "true"
        # Either node can be the primary (CONTRACT.md, "Reading from the replica"):
        # after a failover, these connections move back to whichever is the standby.
        replica = replica_url && new_pool.call(replica_url, "replica", prefer_standby: true)
        UrlStore.new(primary: primary, replica: replica, codes: codes)
      end

    cache_enabled = ENV.fetch("CACHE_ENABLED", "true") == "true"
    rate_limit_enabled = ENV.fetch("RATE_LIMIT_ENABLED", "true") == "true"
    # Seconds a Redis call may take before it fails. Redis answers in well under
    # 1 ms, so 50 ms means it's in trouble. Only a failure trips the circuit breaker
    # (CachedUrlStore, RateLimiter): with a long timeout, a slow Redis never fails,
    # and every request waits on it.
    redis_timeout = Float(ENV.fetch("REDIS_TIMEOUT", "0.05"))
    # One Redis pool for the cache and the rate limiter. A request uses one at a
    # time, so one connection per Puma thread is enough.
    if cache_enabled || rate_limit_enabled
      redis = RedisClient.config(
        url: ENV.fetch("REDIS_URL"),
        connect_timeout: redis_timeout, read_timeout: redis_timeout, write_timeout: redis_timeout
      ).new_pool(size: Integer(ENV.fetch("PUMA_THREADS", "5")), timeout: 1)
    end

    # CACHE_ENABLED=false runs straight against Postgres, for before/after comparisons.
    if cache_enabled
      store = CachedUrlStore.new(
        store,
        redis: redis,
        ttl: Integer(ENV.fetch("CACHE_TTL", "3600")),
        negative_ttl: Integer(ENV.fetch("CACHE_NEGATIVE_TTL", "30")),
        # CACHE_FALLBACK=false answers 503 when Redis is unavailable, instead of
        # reading Postgres alone: the unsafe behaviour, kept for a course mission.
        fallback: ENV.fetch("CACHE_FALLBACK", "true") == "true",
        on_lookup: ->(result) { Metrics::CACHE_LOOKUPS.increment(labels: { result: result.to_s }) },
        on_write: ->(result) { Metrics::CACHE_WRITES.increment(labels: { result: result.to_s }) }
      )
    end

    # RATE_LIMIT_ENABLED=false for load tests: k6 sends every write from one IP.
    if rate_limit_enabled
      set :rate_limiter, RateLimiter.new(
        redis: redis,
        burst: Integer(ENV.fetch("RATE_LIMIT_BURST", "30")),
        per_minute: Integer(ENV.fetch("RATE_LIMIT_PER_MINUTE", "30")),
        on_check: ->(result) { Metrics::RATE_LIMIT_CHECKS.increment(labels: { result: result.to_s }) }
      )
    else
      set :rate_limiter, nil
    end

    # Click events go to their own Redis, the queue (see ClickRecorder). Pointing
    # CLICKS_REDIS_URL at the cache shows what sharing one Redis costs; and
    # CLICKS_ENABLED=false turns recording off, for before/after comparisons.
    if ENV.fetch("CLICKS_ENABLED", "true") == "true"
      queue = RedisClient.config(
        url: ENV.fetch("CLICKS_REDIS_URL"),
        connect_timeout: redis_timeout, read_timeout: redis_timeout, write_timeout: redis_timeout
      ).new_pool(size: Integer(ENV.fetch("PUMA_THREADS", "5")), timeout: 1)
      set :clicks, ClickRecorder.new(
        redis: queue,
        on_record: ->(result) { Metrics::CLICKS.increment(labels: { result: result.to_s }) }
      )
    else
      set :clicks, nil
    end

    set :store, store
    set :base_url, ENV.fetch("BASE_URL", "http://localhost:8080")
    # Seconds the edge (a CDN) may keep a redirect; 0: the edge doesn't keep it.
    set :edge_cache_seconds, Integer(ENV.fetch("EDGE_CACHE_SECONDS", "0"))
  end

  # Order matters: Sinatra tries routes top to bottom, so /healthz must come
  # before the catch-all /:code or it would be treated as a short code.
  #
  # Liveness only: "this process answers HTTP". It doesn't check Postgres or Redis
  # on purpose. They are shared by every instance, so if they were in the check,
  # one database restart would mark every instance unhealthy at once, even though
  # cached reads still work. Database trouble shows up in metrics (503s) instead.
  get "/healthz" do
    content_type "text/plain"
    "ok"
  end

  post "/shorten" do
    content_type :json
    # First, before reading the body: a refused request should cost almost nothing.
    # Invalid requests count too, or garbage would be a free way to load the app.
    if (limit = settings.rate_limiter&.check(client_ip)) && !limit.allowed
      headers "Retry-After" => limit.retry_after.to_s
      halt 429, { error: "too many requests, try again in #{limit.retry_after} s" }.to_json
    end

    # Without a JSON Content-Type, Rack has already read the body while parsing
    # form params and left it at the end. Rewind so we always see the raw JSON.
    request.body.rewind
    long_url = parse_long_url(request.body.read)
    halt 400, { error: long_url[:error] }.to_json if long_url.is_a?(Hash)

    code = settings.store.create(long_url)
    status 201
    { code: code, short_url: "#{settings.base_url}/#{code}" }.to_json
  end

  get "/:code" do
    code = params[:code]
    # Anything that can't be a code is a 404 without a database round trip.
    halt 404 unless CODE_FORMAT.match?(code)

    edge_seconds = 0
    if settings.edge_cache_seconds.positive?
      link = settings.store.resolve(code)
      long_url = link&.long_url
      # Never past the link's expiry, or the edge would redirect an expired link.
      edge_seconds = [settings.edge_cache_seconds, link.expires_in].min.floor if link
    else
      long_url = settings.store.find(code)
    end
    halt 404 unless long_url

    settings.clicks&.record(code) # one Redis write; never fails the redirect
    # s-maxage is for shared caches (the edge) only; max-age=0 keeps browsers asking
    # the edge every time. A redirect the edge answers never reaches us, so its click
    # isn't counted: the trade the edge cache makes.
    cache_control :public, max_age: 0, s_maxage: edge_seconds if edge_seconds.positive?
    # 302, not 301: browsers cache a 301 forever and we'd lose click counts.
    redirect long_url, 302
  end

  # Click counts, as of the click worker's last batch. "/:code" above doesn't match
  # this path: a named parameter never matches a "/".
  get "/:code/stats" do
    code = params[:code]
    halt 404 unless CODE_FORMAT.match?(code)

    stats = settings.store.stats(code)
    halt 404 unless stats

    content_type :json
    { code: code, clicks: stats[:clicks], last_click_at: stats[:last_click_at]&.utc&.iso8601(3) }.to_json
  end

  # The database is down or restarting. 503, not 500: the failure is temporary and
  # not our bug, and Retry-After tells clients when to try again.
  error PgPool::Unavailable do
    warn "db: unavailable, answered 503 (#{env['sinatra.error'].message.lines.first&.strip})"
    content_type :json
    headers "Retry-After" => "1"
    status 503
    { error: "database unavailable, try again" }.to_json
  end

  # Only with CACHE_FALLBACK=false. No log line per request: CachedUrlStore already
  # logs when the circuit opens, and a line for each failed request would flood it.
  error CachedUrlStore::Unavailable do
    content_type :json
    headers "Retry-After" => "1"
    status 503
    { error: "cache unavailable" }.to_json
  end

  private

  # The client's IP as our nginx saw it: the LAST X-Forwarded-For entry, which
  # nginx appends ($proxy_add_x_forwarded_for). Anything before it was sent by the
  # client and can be made up, so keying the limit on it would let anyone dodge
  # it. Rack's request.ip is no good here: it skips private addresses as "trusted
  # proxies", and our real client address (Docker's 172.18.0.1) is private, so it
  # returns the made-up one. REMOTE_ADDR is for requests that skip nginx.
  def client_ip
    forwarded = request.get_header("HTTP_X_FORWARDED_FOR").to_s.split(",").last&.strip
    forwarded.nil? || forwarded.empty? ? request.get_header("REMOTE_ADDR") : forwarded
  end

  # Returns the URL string, or { error: "..." } describing why it's invalid.
  def parse_long_url(raw_body)
    body = JSON.parse(raw_body)
    url = body.is_a?(Hash) ? body["url"] : nil
    return { error: "url is required" } unless url.is_a?(String) && !url.empty?
    return { error: "url is longer than #{MAX_URL_LENGTH} characters" } if url.length > MAX_URL_LENGTH

    uri = URI.parse(url)
    unless %w[http https].include?(uri.scheme) && uri.host && !uri.host.empty?
      return { error: "url must be an http or https URL" }
    end

    url
  rescue JSON::ParserError
    { error: "body must be JSON" }
  rescue URI::InvalidURIError
    { error: "url is not a valid URL" }
  end
end
