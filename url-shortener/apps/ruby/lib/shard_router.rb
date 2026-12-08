require "digest/md5"

# Which shard holds a code. A shard is known by a name ("shard-0"), never by its
# address: the ring places shards by name, so moving a database to another host
# must not move a single key.
module ShardHash
  # The first 4 bytes of the code's MD5, as an unsigned big-endian number from 0 to
  # 2^32 - 1. MD5 because every language has it (Postgres too: md5()), and it
  # spreads neighbouring codes (aUL5BH, aUL5BI) far apart. Not for security.
  def self.of(key) = Digest::MD5.digest(key).unpack1("N")

  def self.check_names!(shards)
    raise ArgumentError, "no shards" if shards.empty?
    raise ArgumentError, "shard names must differ: #{shards.join(', ')}" if shards.uniq.size != shards.size
  end
end

# hash mod N. Simple and perfectly even, but N is in the formula: going from 3 to
# 4 shards changes the answer for 3 keys in 4, most of them between shards that
# were already there.
class ModuloRouter
  attr_reader :shards

  def initialize(shards)
    ShardHash.check_names!(shards)
    @shards = shards.dup.freeze
  end

  def shard_for(key) = @shards[ShardHash.of(key) % @shards.size]
end

# Consistent hashing. Each shard takes `vnodes` points on a ring of 2^32
# positions, at the hash of "<name>#<n>". A key belongs to the first point at or
# after its own hash, wrapping round past the top. A new shard's points take keys
# only from the arcs they land in, so only about 1/N of the keys move, and all of
# them to the new shard. More points per shard even out the arcs.
class HashRing
  attr_reader :shards, :vnodes

  def initialize(shards, vnodes:)
    ShardHash.check_names!(shards)
    raise ArgumentError, "vnodes must be at least 1" unless vnodes.is_a?(Integer) && vnodes >= 1

    @shards = shards.sort.freeze
    @vnodes = vnodes
    # Sorted by position; two points at one position (rare) are ordered by name.
    @points = @shards.flat_map { |s| (0...vnodes).map { |v| [ShardHash.of("#{s}##{v}"), s] } }.sort
    @positions = @points.map(&:first)
  end

  def shard_for(key)
    h = ShardHash.of(key)
    @points[@positions.bsearch_index { _1 >= h } || 0].last
  end
end

# The shard settings, shared by the app and the click worker:
#
#   DB_SHARDS            how many shards; 0 (the default) means one database, no sharding
#   DATABASE_SHARD_URLS  comma-separated connection URLs; the first DB_SHARDS are used,
#                        named shard-0, shard-1, ... by position
#   SHARD_ROUTER         ring (the default) or modulo
#   SHARD_VNODES         points per shard on the ring (default 1000)
#
# Listing more URLs than DB_SHARDS uses lets one setting add a shard: 3 to 4.
class ShardConfig
  ROUTERS = %w[ring modulo].freeze

  attr_reader :router, :urls # urls: { "shard-0" => "postgres://..." }

  def initialize(router, urls)
    @router = router
    @urls = urls
  end

  # nil when DB_SHARDS is 0 or unset.
  def self.from_env(env)
    count = Integer(env.fetch("DB_SHARDS", "0"))
    return nil unless count.positive?

    all = env.fetch("DATABASE_SHARD_URLS").split(",").map(&:strip)
    raise ArgumentError, "DB_SHARDS=#{count}, but DATABASE_SHARD_URLS lists #{all.size}" if count > all.size

    urls = all.first(count).each_with_index.to_h { |url, i| ["shard-#{i}", url] }
    router =
      case (kind = env.fetch("SHARD_ROUTER", "ring"))
      when "ring" then HashRing.new(urls.keys, vnodes: Integer(env.fetch("SHARD_VNODES", "1000")))
      when "modulo" then ModuloRouter.new(urls.keys)
      else raise ArgumentError, "SHARD_ROUTER must be one of #{ROUTERS.join(', ')}, not #{kind.inspect}"
      end
    new(router, urls)
  end
end
