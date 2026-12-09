require "minitest/autorun"
require "pg"
require_relative "../lib/code_generators"

# A stand-in for a Postgres connection: sequences that count, and a urls table
# with a unique code column.
class FakeCodeConn
  Result = Struct.new(:rows) do
    def ntuples = rows.size
    def getvalue(row, col) = rows[row][col]
  end

  attr_reader :rows, :counter_calls

  def initialize(taken: [])
    @sequences = { "urls_id_seq" => 916_132_832, "url_id_blocks" => 10_000_000_000, "snowflake_workers" => 0 }
    @steps = { "urls_id_seq" => 1, "url_id_blocks" => 1000, "snowflake_workers" => 1 }
    @rows = taken.to_h { |code| [code, "https://example.com/taken"] }
    @counter_calls = Hash.new(0)
  end

  def exec(sql)
    name = sql[/nextval\('(\w+)'\)/, 1] or raise "unexpected query: #{sql}"
    @counter_calls[name] += 1
    value = @sequences[name]
    @sequences[name] += @steps[name]
    Result.new([[value.to_s]])
  end

  def exec_params(sql, params)
    if sql.include?("ON CONFLICT (code) DO NOTHING") # RandomCodes
      code, long_url = params
      return Result.new([]) if @rows.key?(code)

      @rows[code] = long_url
      Result.new([["1"]])
    else # INSERT_WITH_ID
      _id, code, long_url = params
      raise PG::UniqueViolation, "duplicate key" if @rows.key?(code)

      @rows[code] = long_url
      Result.new([])
    end
  end
end

class CodeGeneratorsTest < Minitest::Test
  def setup
    @conn = FakeCodeConn.new
    @counter = 0
    @collisions = 0
  end

  def build(strategy, **options)
    CodeGenerators.build(strategy, on_counter: -> { @counter += 1 },
                                   on_collision: -> { @collisions += 1 }, **options)
  end

  def test_sequence_asks_the_counter_for_every_link_and_codes_come_in_order
    codes = build("sequence")
    made = 3.times.map { codes.insert(@conn, "https://example.com") }

    assert_equal %w[100000 100001 100002], made
    assert_equal 3, @counter
  end

  def test_ranges_ask_the_counter_once_per_1000_links
    codes = build("ranges")
    made = 1001.times.map { codes.insert(@conn, "https://example.com") }

    assert_equal 2, @counter # one block for the first 1,000, another for the 1,001st
    assert_equal Base62.encode(10_000_000_000), made.first
    assert_equal Base62.encode(10_000_000_999), made[999]
    assert_equal Base62.encode(10_000_001_000), made.last # the next block
    assert_equal 6, made.first.length
  end

  def test_two_instances_get_different_blocks
    first = build("ranges").insert(@conn, "https://example.com/a")
    second = build("ranges").insert(@conn, "https://example.com/b")

    assert_equal Base62.encode(10_000_000_000), first
    assert_equal Base62.encode(10_000_001_000), second # 999 ids between them stay with the first
  end

  def test_snowflake_asks_the_counter_once_per_process_for_its_worker_id
    codes = build("snowflake")
    made = 5.times.map { codes.insert(@conn, "https://example.com") }

    assert_equal 1, @counter
    assert_equal 0, codes.worker_id
    assert_equal 5, made.uniq.size
    assert(made.all? { |code| (10..11).cover?(code.length) }) # 11 from May 2032
  end

  def test_two_snowflake_processes_get_different_worker_ids
    a = build("snowflake")
    b = build("snowflake")
    a.insert(@conn, "https://example.com/a")
    b.insert(@conn, "https://example.com/b")

    refute_equal a.worker_id, b.worker_id
  end

  def test_random_codes_never_ask_the_counter
    codes = build("random")
    made = 50.times.map { codes.insert(@conn, "https://example.com") }

    assert_equal 0, @counter
    assert(made.all? { |code| code.match?(/\A[0-9a-zA-Z]{7}\z/) })
    assert_equal 50, made.uniq.size
  end

  def test_a_taken_random_code_is_retried_with_another
    conn = FakeCodeConn.new(taken: ["aaaaaaa"])
    picks = %w[aaaaaaa bbbbbbb]
    codes = RandomCodes.new(length: 7, on_collision: -> { @collisions += 1 }, random: ->(_) { picks.shift })

    assert_equal "bbbbbbb", codes.insert(conn, "https://example.com/new")
    assert_equal 1, @collisions
    assert_equal "https://example.com/taken", conn.rows["aaaaaaa"] # untouched
  end

  def test_random_gives_up_after_its_attempts
    conn = FakeCodeConn.new(taken: ["aaaaaaa"])
    codes = RandomCodes.new(length: 7, attempts: 3, random: ->(_) { "aaaaaaa" })

    assert_raises(RandomCodes::NoFreeCode) { codes.insert(conn, "https://example.com/new") }
  end

  # Sharded: the code picks the shard, so it has to exist before the insert.
  def test_attempt_hands_each_new_code_to_the_block_until_one_is_stored
    picks = %w[aaaaaaa bbbbbbb]
    tried = []
    codes = RandomCodes.new(length: 7, on_collision: -> { @collisions += 1 }, random: ->(_) { picks.shift })

    code = codes.attempt { |c| tried << c; c == "bbbbbbb" }

    assert_equal "bbbbbbb", code
    assert_equal %w[aaaaaaa bbbbbbb], tried
    assert_equal 1, @collisions
  end

  # While shards move, only codes that stay on one shard are used: refused draws
  # cost nothing (no insert), so they count neither as attempts nor as collisions.
  def test_attempt_skips_codes_the_pick_refuses_without_counting_them
    picks = %w[aaaaaaa aaaaaaa bbbbbbb]
    codes = RandomCodes.new(length: 7, attempts: 1, on_collision: -> { @collisions += 1 }, random: ->(_) { picks.shift })

    assert_equal "bbbbbbb", codes.attempt(pick: ->(code) { code != "aaaaaaa" }) { true }
    assert_equal 0, @collisions
  end

  def test_attempt_gives_up_after_its_attempts
    codes = RandomCodes.new(length: 7, attempts: 3, random: ->(_) { "aaaaaaa" })
    tries = 0

    assert_raises(RandomCodes::NoFreeCode) { codes.attempt { tries += 1; false } }
    assert_equal 3, tries
  end

  def test_random_codes_must_be_6_to_16_characters
    assert_raises(ArgumentError) { build("random", length: 5) }
    assert_raises(ArgumentError) { build("random", length: 17) }
  end

  def test_an_unknown_strategy_is_refused
    error = assert_raises(ArgumentError) { build("uuid") }
    assert_match "sequence, ranges, snowflake, random", error.message
  end
end
