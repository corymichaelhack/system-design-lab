require_relative "../lib/pg_pool"

# A stand-in for PgPool that answers the insert, lookup and stats queries from hashes. Set
# `down = true` to make it fail the way PgPool does when its database can't be reached.
class FakeDbPool
  Result = Struct.new(:rows) do
    def ntuples = rows.size
    def getvalue(row, col) = rows[row][col]
  end

  attr_reader :queries, :links
  attr_accessor :down

  def initialize(links = {}, clicks = {})
    @links = links
    @clicks = clicks # code => [clicks, last click as epoch seconds]
    @queries = 0
    @down = false
  end

  def size = 5
  def available = 5

  def with(retry_once: false)
    @queries += 1
    raise PgPool::Unavailable, 'could not translate host name "db-replica" to address' if down

    yield self
  end

  def exec_params(sql, params)
    code = params.first
    if sql.start_with?("INSERT INTO urls") # ON CONFLICT (code) DO NOTHING RETURNING code
      return Result.new([]) if @links.key?(code)

      @links[code] = params[1]
      return Result.new([[code]])
    end
    return Result.new([]) unless @links.key?(code)
    return Result.new([@clicks.fetch(code, [0, nil])]) if sql.include?("click_counts")

    Result.new([[@links[code], nil]])
  end
end
