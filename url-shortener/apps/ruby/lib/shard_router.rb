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

# Which shards hold the links: the router for now and, while a move runs, the
# router from before it. Reads try the new owner, then the old one; new links get
# codes that stay on one shard (ShardedUrlStore). A layout that never changes is its
# own source (#current); ShardLayoutFile gives one that does.
ShardLayout = Struct.new(:router, :old_router, keyword_init: true) do
  def moving? = !old_router.nil?
  def current = self
end

# The shard settings, shared by the app, the click worker and the scripts:
#
#   DB_SHARDS            how many shards hold the links; 0 (the default) means one
#                        database, no sharding
#   DB_SHARDS_FROM       while moving links between layouts: how many held them before
#   DATABASE_SHARD_URLS  comma-separated connection URLs, named shard-0, shard-1, ...
#                        by position; the first DB_SHARDS hold links
#   SHARD_ROUTER         ring (the default) or modulo
#   SHARD_VNODES         points per shard on the ring (default 1000)
#
# Every listed shard gets a pool, used or not, so the layout can grow from 3 to 4
# while the apps run (ShardLayoutFile).
class ShardConfig
  ROUTERS = %w[ring modulo].freeze

  attr_reader :urls, :layout # urls: { "shard-0" => "postgres://..." }; layout: the settings'

  def initialize(urls:, kind:, vnodes:, count:, from: nil)
    @urls = urls
    @kind = kind
    @vnodes = vnodes
    @layout = layout_for(count, from)
  end

  def router = @layout.router

  # The first `count` shards, moving from the first `from` if given.
  def layout_for(count, from = nil)
    [count, from].compact.each do |n|
      raise ArgumentError, "#{n} shards, but DATABASE_SHARD_URLS lists #{@urls.size}" unless (1..@urls.size).cover?(n)
    end
    ShardLayout.new(router: build(count), old_router: from && from != count ? build(from) : nil)
  end

  # nil when DB_SHARDS is 0 or unset.
  def self.from_env(env)
    count = Integer(env.fetch("DB_SHARDS", "0"))
    return nil unless count.positive?

    urls = env.fetch("DATABASE_SHARD_URLS").split(",").map(&:strip).each_with_index.to_h { |url, i| ["shard-#{i}", url] }
    kind = env.fetch("SHARD_ROUTER", "ring")
    raise ArgumentError, "SHARD_ROUTER must be one of #{ROUTERS.join(', ')}, not #{kind.inspect}" unless ROUTERS.include?(kind)

    from = env["DB_SHARDS_FROM"].to_s.empty? ? nil : Integer(env["DB_SHARDS_FROM"])
    new(urls: urls, kind: kind, vnodes: Integer(env.fetch("SHARD_VNODES", "1000")), count: count, from: from)
  end

  private

  def build(count)
    names = @urls.keys.first(count)
    @kind == "ring" ? HashRing.new(names, vnodes: @vnodes) : ModuloRouter.new(names)
  end
end

# The layout to follow while running: the settings', unless a file
# (SHARD_LAYOUT_FILE) says otherwise, in lines like the settings:
#
#   DB_SHARDS=4
#   DB_SHARDS_FROM=3
#
# refresh reads the file again: the app every second (watch), the click worker
# before each batch. So every instance follows a change within about a second,
# without a restart: the stand-in for a config service (etcd, ZooKeeper) that
# hands every server the same shard map. A file that makes no sense is logged and
# ignored; no file (or an empty one) means the settings.
class ShardLayoutFile
  attr_reader :current

  def initialize(config, path:, log: ->(message) { warn(message) })
    @config = config
    @path = path
    @log = log
    @text = ""
    @current = config.layout
    refresh
  end

  # Returns the layout now in force.
  def refresh
    text = read
    return @current if text == @text

    @text = text
    from_file = !text.strip.empty?
    @current = from_file ? parse(text) : @config.layout
    @log.call("shards: #{describe(@current)} (#{from_file ? @path : 'the settings'})")
    @current
  rescue ArgumentError => e
    @log.call("shards: #{@path} ignored (#{e.message}); still #{describe(@current)}")
    @current
  end

  def watch(every: 1.0)
    Thread.new do
      loop do
        sleep every
        refresh
      rescue StandardError => e
        @log.call("shards: couldn't read #{@path} (#{e.class}: #{e.message})")
      end
    end
  end

  private

  def read
    File.read(@path)
  rescue Errno::ENOENT
    ""
  end

  def parse(text)
    values = text.lines.map(&:strip).reject { _1.empty? || _1.start_with?("#") }.to_h { _1.split("=", 2).map(&:strip) }
    unknown = values.keys - %w[DB_SHARDS DB_SHARDS_FROM]
    raise ArgumentError, "unknown #{unknown.join(', ')}" unless unknown.empty?
    raise ArgumentError, "no DB_SHARDS" unless values["DB_SHARDS"]

    @config.layout_for(Integer(values["DB_SHARDS"]), values["DB_SHARDS_FROM"] && Integer(values["DB_SHARDS_FROM"]))
  end

  def describe(layout)
    now = "#{layout.router.shards.size} shards"
    layout.moving? ? "moving from #{layout.old_router.shards.size} shards to #{now}" : now
  end
end
