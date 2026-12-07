require "sinatra/base"
require "json"
require "uri"
require "redis-client"
require_relative "lib/url_store"
require_relative "lib/cached_url_store"
require_relative "lib/metrics"

class Shortener < Sinatra::Base
  MAX_URL_LENGTH = 2048
  CODE_FORMAT = /\A[0-9a-zA-Z]{1,16}\z/ # base62, and fits the VARCHAR(16) column

  configure do
    pool_size = Integer(ENV.fetch("DB_POOL", "5"))
    primary = PgPool.new(ENV.fetch("DATABASE_URL"), size: pool_size)
    # READ_REPLICA_ENABLED=false sends lookups to the primary, for comparisons.
    replica_url = ENV["DATABASE_REPLICA_URL"] if ENV.fetch("READ_REPLICA_ENABLED", "true") == "true"
    replica = replica_url && PgPool.new(replica_url, size: pool_size)
    store = UrlStore.new(primary: primary, replica: replica)

    # CACHE_ENABLED=false runs straight against Postgres, for before/after comparisons.
    if ENV.fetch("CACHE_ENABLED", "true") == "true"
      redis = RedisClient.config(
        url: ENV.fetch("REDIS_URL"),
        connect_timeout: 0.5, read_timeout: 0.5, write_timeout: 0.5
      ).new_pool(size: Integer(ENV.fetch("PUMA_THREADS", "5")), timeout: 1)

      store = CachedUrlStore.new(
        store,
        redis: redis,
        ttl: Integer(ENV.fetch("CACHE_TTL", "3600")),
        negative_ttl: Integer(ENV.fetch("CACHE_NEGATIVE_TTL", "30")),
        on_lookup: ->(result) { Metrics::CACHE_LOOKUPS.increment(labels: { result: result.to_s }) }
      )
    end

    set :store, store
    set :base_url, ENV.fetch("BASE_URL", "http://localhost:8080")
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

    long_url = settings.store.find(code)
    halt 404 unless long_url

    # 302, not 301: browsers cache a 301 forever and we'd lose click counts.
    redirect long_url, 302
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

  private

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
