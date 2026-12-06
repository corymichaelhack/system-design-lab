require "sinatra/base"
require "json"
require "uri"
require_relative "lib/url_store"

class Shortener < Sinatra::Base
  MAX_URL_LENGTH = 2048
  CODE_FORMAT = /\A[0-9a-zA-Z]{1,16}\z/ # base62, and fits the VARCHAR(16) column

  configure do
    set :store, UrlStore.new(
      database_url: ENV.fetch("DATABASE_URL"),
      pool_size: Integer(ENV.fetch("DB_POOL", "5"))
    )
    set :base_url, ENV.fetch("BASE_URL", "http://localhost:8080")
  end

  # Order matters: Sinatra tries routes top to bottom, so /healthz must come
  # before the catch-all /:code or it would be treated as a short code.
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
