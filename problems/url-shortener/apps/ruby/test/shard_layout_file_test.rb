require "minitest/autorun"
require "tmpdir"
require_relative "../lib/shard_router"

# The shard layout the apps follow while they run: the settings, unless a file
# says otherwise. Every app instance and the click worker read it again each
# second, so a layout change reaches all of them without a restart.
class ShardLayoutFileTest < Minitest::Test
  URLS = %w[shard-0 shard-1 shard-2 shard-3].map { "postgres://app@#{_1}:5432/shortener" }.join(",")
  THREE = %w[shard-0 shard-1 shard-2].freeze
  FOUR = (THREE + %w[shard-3]).freeze

  def setup
    @dir = Dir.mktmpdir
    @path = File.join(@dir, "shard-layout")
    @logs = []
    @config = ShardConfig.from_env("DB_SHARDS" => "3", "DATABASE_SHARD_URLS" => URLS)
  end

  def teardown = FileUtils.remove_entry(@dir)

  def layouts = ShardLayoutFile.new(@config, path: @path, log: ->(message) { @logs << message })

  def test_without_the_file_the_layout_comes_from_the_settings
    layout = layouts.current

    assert_equal THREE, layout.router.shards
    refute layout.moving?
  end

  def test_the_file_overrides_the_settings_and_each_refresh_reads_it_again
    source = layouts
    File.write(@path, "DB_SHARDS=4\nDB_SHARDS_FROM=3\n")
    source.refresh

    assert source.current.moving?
    assert_equal [FOUR, THREE], [source.current.router.shards, source.current.old_router.shards]

    File.write(@path, "DB_SHARDS=4\n")
    source.refresh

    refute source.current.moving?
    assert_equal FOUR, source.current.router.shards
    assert_equal 2, @logs.size, "say so each time the layout changes"
  end

  def test_an_unchanged_file_keeps_the_same_layout
    File.write(@path, "DB_SHARDS=4\n")
    source = layouts
    before = source.current
    source.refresh

    assert_same before, source.current
  end

  def test_a_layout_that_makes_no_sense_is_ignored_and_logged
    source = layouts
    File.write(@path, "DB_SHARDS=9\n") # only 4 shards are listed
    source.refresh

    assert_equal THREE, source.current.router.shards
    assert_match(/ignored/, @logs.last)
  end

  def test_removing_the_file_goes_back_to_the_settings
    File.write(@path, "DB_SHARDS=4\n")
    source = layouts
    File.delete(@path)
    source.refresh

    assert_equal THREE, source.current.router.shards
  end
end
