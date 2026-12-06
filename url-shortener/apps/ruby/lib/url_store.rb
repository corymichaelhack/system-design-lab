require "pg"
require "connection_pool"
require_relative "base62"

# All database access lives here. In Weekend 2 a cached store wraps this one
# (cache-aside), and the app code doesn't have to change.
class UrlStore
  def initialize(database_url:, pool_size:)
    @pool = ConnectionPool.new(size: pool_size, timeout: 5) do
      PG.connect(database_url)
    end
  end

  # For the db_pool_* metrics.
  def pool_stats
    { size: @pool.size, available: @pool.available }
  end

  # Steps 1-3 of "Code generation" in CONTRACT.md.
  def create(long_url)
    @pool.with do |conn|
      id = conn.exec("SELECT nextval('urls_id_seq')").getvalue(0, 0).to_i
      code = Base62.encode(id)
      conn.exec_params(
        "INSERT INTO urls (id, code, long_url) VALUES ($1, $2, $3)",
        [id, code, long_url]
      )
      code
    end
  end

  # Returns the long URL, or nil if the code is unknown or expired.
  def find(code)
    @pool.with do |conn|
      result = conn.exec_params(<<~SQL, [code])
        SELECT long_url FROM urls
        WHERE code = $1 AND (expires_at IS NULL OR expires_at > now())
      SQL
      result.ntuples.zero? ? nil : result.getvalue(0, 0)
    end
  end
end
