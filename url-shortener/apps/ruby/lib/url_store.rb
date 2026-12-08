require_relative "circuit_breaker"
require_relative "code_generators"
require_relative "link"
require_relative "pg_pool"

# All database access lives here. CachedUrlStore wraps this one (cache-aside),
# and the app code doesn't have to change.
#
# Writes go to the primary. Lookups go to the read replica when there is one, and
# to the primary when the replica doesn't have the link or can't be reached.
class UrlStore
  # codes: how a new link gets its code (CodeGenerators); base62 of a sequence by default.
  def initialize(primary:, replica: nil, codes: SequenceCodes.new,
                 replica_breaker: CircuitBreaker.new(threshold: 3, cooldown: 5),
                 log: ->(message) { warn(message) })
    @primary = primary
    @replica = replica
    @codes = codes
    @replica_breaker = replica_breaker
    @log = log
  end

  # For the db_pool_* metrics: { primary: { size:, available: }, replica: {...} }.
  def pool_stats
    pools = { primary: @primary, replica: @replica }.compact
    pools.transform_values { |pool| { size: pool.size, available: pool.available } }
  end

  # "Code generation" in CONTRACT.md. Never retried if the connection breaks: see
  # PgPool#with. (RandomCodes tries another code after a collision, which is
  # safe: the INSERT that collided stored nothing.)
  def create(long_url)
    @primary.with { |conn| @codes.insert(conn, long_url) }
  end

  # Stores a link under a code made beforehand, on the primary. Returns false if
  # the code is taken (nothing stored). For a shard, where the code decides the
  # shard before anything is written (ShardedUrlStore).
  def insert(code, long_url)
    @primary.with { |conn| conn.exec_params(INSERT, [code, long_url]).ntuples == 1 }
  end

  # Returns the long URL, or nil if the code is unknown or expired.
  def find(code)
    lookup(code)&.fetch(:long_url)
  end

  # Returns a Link (the long URL and how long that stays true), or nil.
  def resolve(code) = Link.from(lookup(code), now: Time.now)

  # Returns { long_url:, expires_at: } (expires_at a Time, or nil for never),
  # or nil if the code is unknown or expired. The cache needs expires_at so it
  # never keeps a link longer than the link lives.
  #
  # The replica applies the primary's changes a few milliseconds late ("replication
  # lag"), so a link created a moment ago may not be there yet. A "not found" from
  # the replica is therefore checked on the primary before anyone, the cache
  # included, is told the code doesn't exist. Found links never need the primary.
  def lookup(code) = read { |pool| lookup_on(pool, code) }

  # GET /{code}/stats: { clicks:, last_click_at: } (a Time, or nil before the first
  # click), or nil if the code is unknown or expired. Read like a lookup, replica
  # first. The click worker updates the counts in batches, so they trail the real
  # clicks by a batch or so either way.
  def stats(code) = read { |pool| stats_on(pool, code) }

  private

  INSERT = "INSERT INTO urls (code, long_url) VALUES ($1, $2) ON CONFLICT (code) DO NOTHING RETURNING code".freeze

  # Runs a read on the replica, and on the primary if the replica returned nil.
  def read(&query)
    found = on_replica(&query) if @replica
    found || query.call(@primary)
  end

  # nil if the replica doesn't have the code or can't answer; either way the
  # primary decides. A replica that keeps failing is skipped for a few seconds
  # (the same circuit breaker as Redis), so reads don't each wait on it.
  def on_replica
    return nil unless @replica_breaker.allow?

    found = yield @replica
    @log.call("db: replica is back, circuit closed") if @replica_breaker.success!
    found
  rescue PgPool::Unavailable, PG::Error => e
    if @replica_breaker.failure!
      @log.call("db: replica unavailable (#{e.message.lines.first&.strip}); " \
                "reading from the primary, retrying in a few seconds")
    end
    nil
  end

  def lookup_on(pool, code)
    pool.with(retry_once: true) do |conn| # a lookup is safe to repeat
      result = conn.exec_params(<<~SQL, [code])
        SELECT long_url, extract(epoch FROM expires_at)::float8 FROM urls
        WHERE code = $1 AND (expires_at IS NULL OR expires_at > now())
      SQL
      next nil if result.ntuples.zero?

      expires = result.getvalue(0, 1)
      { long_url: result.getvalue(0, 0), expires_at: expires && Time.at(Float(expires)) }
    end
  end

  # LEFT JOIN: a link nobody has clicked yet has no click_counts row, and shows 0.
  def stats_on(pool, code)
    pool.with(retry_once: true) do |conn|
      result = conn.exec_params(<<~SQL, [code])
        SELECT coalesce(c.clicks, 0), extract(epoch FROM c.last_click_at)::float8
        FROM urls u LEFT JOIN click_counts c ON c.code = u.code
        WHERE u.code = $1 AND (u.expires_at IS NULL OR u.expires_at > now())
      SQL
      next nil if result.ntuples.zero?

      last = result.getvalue(0, 1)
      { clicks: Integer(result.getvalue(0, 0)), last_click_at: last && Time.at(Float(last)) }
    end
  end
end
