require "pg"
require "connection_pool"
require_relative "base62"

# All database access lives here. CachedUrlStore wraps this one (cache-aside),
# and the app code doesn't have to change.
#
# Writes go to the primary. Lookups go to the read replica when there is one.
class UrlStore
  def initialize(database_url:, pool_size:, replica_url: nil)
    @pool = connection_pool(database_url, pool_size)
    @replica_pool = replica_url && connection_pool(replica_url, pool_size)
  end

  # For the db_pool_* metrics: { primary: { size:, available: }, replica: {...} }.
  def pool_stats
    pools = { primary: @pool, replica: @replica_pool }.compact
    pools.transform_values { |pool| { size: pool.size, available: pool.available } }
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
    lookup(code)&.fetch(:long_url)
  end

  # Returns { long_url:, expires_at: } (expires_at a Time, or nil for never),
  # or nil if the code is unknown or expired. The cache needs expires_at so it
  # never keeps a link longer than the link lives.
  #
  # The replica applies the primary's changes a few milliseconds late ("replication
  # lag"), so a link created a moment ago may not be there yet. A "not found" from
  # the replica is therefore checked on the primary before anyone, the cache
  # included, is told the code doesn't exist. Found links never need the primary.
  def lookup(code)
    return lookup_on(@pool, code) unless @replica_pool

    lookup_on(@replica_pool, code) || lookup_on(@pool, code)
  end

  private

  def connection_pool(url, size)
    ConnectionPool.new(size: size, timeout: 5) { PG.connect(url) }
  end

  def lookup_on(pool, code)
    pool.with do |conn|
      result = conn.exec_params(<<~SQL, [code])
        SELECT long_url, extract(epoch FROM expires_at)::float8 FROM urls
        WHERE code = $1 AND (expires_at IS NULL OR expires_at > now())
      SQL
      next nil if result.ntuples.zero?

      expires = result.getvalue(0, 1)
      { long_url: result.getvalue(0, 0), expires_at: expires && Time.at(Float(expires)) }
    end
  end
end
