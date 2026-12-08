require "minitest/autorun"
require_relative "../lib/base62"
require_relative "../lib/shard_router"

class ShardRouterTest < Minitest::Test
  THREE = %w[shard-0 shard-1 shard-2].freeze
  FOUR = (THREE + %w[shard-3]).freeze
  # Codes shaped like real ones, in order: hashing must spread neighbours apart.
  KEYS = Array.new(20_000) { |i| Base62.encode(916_132_832 + i) }.freeze

  def share_moved(before, after) = KEYS.count { before.shard_for(_1) != after.shard_for(_1) }.fdiv(KEYS.size)

  def test_the_hash_is_the_first_4_bytes_of_md5_so_every_language_gets_the_same_number
    assert_equal 0x90015098, ShardHash.of("abc") # MD5("abc") = 900150983cd24fb0...
  end

  def test_modulo_picks_the_shard_at_hash_mod_n
    assert_equal THREE[0x90015098 % 3], ModuloRouter.new(THREE).shard_for("abc")
  end

  def test_modulo_moves_three_quarters_of_the_keys_when_a_fourth_shard_is_added
    assert_in_delta 0.75, share_moved(ModuloRouter.new(THREE), ModuloRouter.new(FOUR)), 0.02
  end

  def test_modulo_also_moves_keys_between_shards_that_were_already_there
    before, after = ModuloRouter.new(THREE), ModuloRouter.new(FOUR)
    between_old = KEYS.count { |k| (to = after.shard_for(k)) != before.shard_for(k) && to != "shard-3" }

    assert_in_delta 0.5, between_old.fdiv(KEYS.size), 0.02
  end

  def test_the_ring_sends_a_key_to_the_first_virtual_node_at_or_after_its_hash
    ring = HashRing.new(THREE, vnodes: 4)
    points = THREE.flat_map { |s| (0...4).map { |v| [ShardHash.of("#{s}##{v}"), s] } }.sort

    KEYS.first(500).each do |key|
      h = ShardHash.of(key)
      expected = (points.find { |position, _| position >= h } || points.first).last
      assert_equal expected, ring.shard_for(key), key
    end
  end

  def test_a_key_past_the_last_virtual_node_wraps_round_to_the_first
    ring = HashRing.new(THREE, vnodes: 1)
    points = THREE.map { |s| [ShardHash.of("#{s}#0"), s] }.sort
    key = KEYS.find { ShardHash.of(_1) > points.last.first }

    assert_equal points.first.last, ring.shard_for(key)
  end

  def test_adding_a_shard_moves_keys_only_to_the_new_one
    before, after = HashRing.new(THREE, vnodes: 64), HashRing.new(FOUR, vnodes: 64)
    moved_to = KEYS.filter_map { |k| to = after.shard_for(k); to unless to == before.shard_for(k) }.uniq

    assert_equal ["shard-3"], moved_to
  end

  def test_adding_a_fourth_shard_moves_about_a_quarter_of_the_keys
    assert_in_delta 0.25, share_moved(HashRing.new(THREE, vnodes: 256), HashRing.new(FOUR, vnodes: 256)), 0.05
  end

  def test_removing_a_shard_moves_only_the_keys_it_held
    before, after = HashRing.new(FOUR, vnodes: 64), HashRing.new(THREE, vnodes: 64)
    moved_from = KEYS.filter_map { |k| from = before.shard_for(k); from unless after.shard_for(k) == from }.uniq

    assert_equal ["shard-3"], moved_from
  end

  def test_the_order_the_shards_are_listed_in_does_not_matter
    a, b = HashRing.new(THREE, vnodes: 16), HashRing.new(THREE.reverse, vnodes: 16)

    assert(KEYS.first(2_000).all? { a.shard_for(_1) == b.shard_for(_1) })
  end

  def test_with_enough_virtual_nodes_every_shard_gets_close_to_its_share
    ring = HashRing.new(THREE, vnodes: 1000)
    shares = KEYS.map { ring.shard_for(_1) }.tally.transform_values { _1.fdiv(KEYS.size) }

    shares.each_value { |share| assert_in_delta 1 / 3r, share, 0.05 }
  end

  URLS = %w[shard-0 shard-1 shard-2 shard-3].map { "postgres://app@#{_1}:5432/shortener" }.join(",")

  def test_without_db_shards_there_is_one_database
    assert_nil ShardConfig.from_env({})
    assert_nil ShardConfig.from_env("DB_SHARDS" => "0", "DATABASE_SHARD_URLS" => URLS)
  end

  def test_every_url_is_named_by_position_and_db_shards_picks_how_many_hold_links
    config = ShardConfig.from_env("DB_SHARDS" => "3", "DATABASE_SHARD_URLS" => URLS)

    assert_equal FOUR, config.urls.keys # a pool for each, so the layout can grow without a restart
    assert_equal "postgres://app@shard-2:5432/shortener", config.urls["shard-2"]
    assert_instance_of HashRing, config.router
    assert_equal [THREE, 1000], [config.router.shards, config.router.vnodes]
    refute config.layout.moving?
  end

  def test_db_shards_from_describes_a_move_with_the_new_layout_first
    layout = ShardConfig.from_env("DB_SHARDS" => "4", "DB_SHARDS_FROM" => "3", "DATABASE_SHARD_URLS" => URLS).layout

    assert layout.moving?
    assert_equal [FOUR, THREE], [layout.router.shards, layout.old_router.shards]
  end

  def test_the_router_and_its_points_per_shard_can_be_set
    modulo = ShardConfig.from_env("DB_SHARDS" => "4", "DATABASE_SHARD_URLS" => URLS, "SHARD_ROUTER" => "modulo")
    ring = ShardConfig.from_env("DB_SHARDS" => "2", "DATABASE_SHARD_URLS" => URLS, "SHARD_VNODES" => "10")

    assert_instance_of ModuloRouter, modulo.router
    assert_equal FOUR, modulo.router.shards
    assert_equal 10, ring.router.vnodes
  end

  def test_more_shards_than_urls_or_an_unknown_router_stops_the_app_at_startup
    assert_raises(ArgumentError) { ShardConfig.from_env("DB_SHARDS" => "5", "DATABASE_SHARD_URLS" => URLS) }
    assert_raises(ArgumentError) do
      ShardConfig.from_env("DB_SHARDS" => "3", "DB_SHARDS_FROM" => "5", "DATABASE_SHARD_URLS" => URLS)
    end
    assert_raises(ArgumentError) do
      ShardConfig.from_env("DB_SHARDS" => "3", "DATABASE_SHARD_URLS" => URLS, "SHARD_ROUTER" => "jump")
    end
  end

  def test_shards_must_be_named_once_each
    assert_raises(ArgumentError) { ModuloRouter.new([]) }
    assert_raises(ArgumentError) { HashRing.new(%w[shard-0 shard-0], vnodes: 8) }
    assert_raises(ArgumentError) { HashRing.new(THREE, vnodes: 0) }
  end
end
