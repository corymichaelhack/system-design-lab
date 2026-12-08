require_relative "code_generators"
require_relative "shard_router"
require_relative "url_store"

# Links split across several databases by code. Each shard is a UrlStore of its
# own; the layout's router says which one holds a code, so a request asks one shard.
# Same methods as UrlStore, so CachedUrlStore and the app don't change.
#
# Codes must be random: the other strategies make codes from one shared counter,
# the thing sharding is meant to remove. A new code is made first, then stored on
# its shard. If its shard already has it, the next code may route elsewhere.
#
# While links move to a new layout (ShardLayout#moving?):
# - a read asks the code's new owner, then its old owner if that's another shard:
#   until the copy reaches a code, only the old owner has it;
# - a new link gets a code that both layouts put on the same shard, so instances
#   that haven't switched to the moving layout yet still find it. With the ring
#   about 3 codes in 4 stay; with modulo, 1 in 4. Codes are drawn in memory, so
#   refusing one costs nothing.
class ShardedUrlStore
  # shards: { "shard-0" => UrlStore, ... }, every shard either layout may use;
  # layout: #current gives a ShardLayout (a ShardLayoutFile follows changes);
  # codes: a RandomCodes.
  def initialize(shards:, layout:, codes:)
    @shards = shards
    @layout = layout
    @codes = codes
  end

  def create(long_url)
    layout = @layout.current
    stays = ->(code) { layout.router.shard_for(code) == layout.old_router.shard_for(code) } if layout.moving?
    @codes.attempt(pick: stays) { |code| @shards.fetch(layout.router.shard_for(code)).insert(code, long_url) }
  end

  def find(code) = read(code) { _1.find(code) }
  def resolve(code) = read(code) { _1.resolve(code) }
  def lookup(code) = read(code) { _1.lookup(code) }
  def stats(code) = read(code) { _1.stats(code) }

  # For the db_pool_* metrics, one pool per shard: { "shard-0" => { size:, available: } }.
  def pool_stats = @shards.transform_values { |store| store.pool_stats.fetch(:primary) }

  private

  def read(code)
    layout = @layout.current
    owner = layout.router.shard_for(code)
    found = yield @shards.fetch(owner)
    return found if found || !layout.moving?

    before = layout.old_router.shard_for(code)
    before == owner ? nil : yield(@shards.fetch(before))
  end
end
