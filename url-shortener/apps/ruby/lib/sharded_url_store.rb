require_relative "code_generators"
require_relative "url_store"

# Links split across several databases by code. Each shard is a UrlStore of its
# own; the router says which one holds a code, so every request asks exactly one.
# Same methods as UrlStore, so CachedUrlStore and the app don't change.
#
# Codes must be random: the other strategies make codes from one shared counter,
# the thing sharding is meant to remove. A new code is made first, then stored on
# its shard. If its shard already has it, the next code may route elsewhere.
class ShardedUrlStore
  # shards: { "shard-0" => UrlStore, ... }; router: shard_for(code) gives a name;
  # codes: a RandomCodes.
  def initialize(shards:, router:, codes:)
    @shards = shards
    @router = router
    @codes = codes
  end

  def create(long_url) = @codes.attempt { |code| shard(code).insert(code, long_url) }
  def find(code) = shard(code).find(code)
  def resolve(code) = shard(code).resolve(code)
  def lookup(code) = shard(code).lookup(code)
  def stats(code) = shard(code).stats(code)

  # For the db_pool_* metrics, one pool per shard: { "shard-0" => { size:, available: } }.
  def pool_stats = @shards.transform_values { |store| store.pool_stats.fetch(:primary) }

  private

  def shard(code) = @shards.fetch(@router.shard_for(code))
end
