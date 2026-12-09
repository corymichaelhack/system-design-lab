# Random codes fill their space: how many tries does each new one take? Fills a
# scratch table with random codes of LENGTH characters, through RandomCodes as the
# app makes them, and compares the tries per code with the math. At fill f, a try
# collides with probability f, so a code takes 1/(1 - f) tries on average.
# The table is TEMP: Postgres drops it when this connection closes.
#
#   docker compose run --rm --no-deps -T -v ./scripts/code_collisions.rb:/code_collisions.rb:ro \
#     ruby ruby /code_collisions.rb [LENGTH, default 3] [FILL, default 0.9]
require "pg"
require "/app/lib/code_generators"

length = Integer(ARGV.fetch(0, "3"))
fill = Float(ARGV.fetch(1, "0.9"))
space = 62**length
conn = PG.connect(ENV.fetch("DATABASE_URL"))
conn.exec(<<~SQL)
  CREATE TEMP TABLE collision_demo (id BIGSERIAL PRIMARY KEY, code VARCHAR(16) NOT NULL UNIQUE, long_url TEXT NOT NULL)
SQL
collisions = 0
codes = RandomCodes.new(length: length, attempts: 10_000, table: "collision_demo",
                        on_collision: -> { collisions += 1 })
now = -> { Process.clock_gettime(Process::CLOCK_MONOTONIC) }

puts "#{length}-character random codes: #{space.to_s.reverse.scan(/\d{1,3}/).join(',').reverse} possible. Filling to #{(fill * 100).round}%."
puts
puts "Fill        Tries per code (measured)  (math: 1/(1-f), averaged)  Time per code"
stored = 0
steps = (fill * 10).round
(1..steps).each do |step|
  f1, f2 = (step - 1) / 10.0, step / 10.0
  target = (space * f2).floor
  stored_before, collisions_before, started = stored, collisions, now.call
  while stored < target
    codes.insert(conn, "https://example.com/demo")
    stored += 1
  end
  made = stored - stored_before
  tries = (made + collisions - collisions_before).to_f / made
  expected = Math.log((1 - f1) / (1 - f2)) / (f2 - f1)
  printf("%3d-%3d%%    %25.2f  %26.2f  %10.2f ms\n", f1 * 100, f2 * 100, tries, expected,
         (now.call - started) * 1000 / made)
end
puts
puts "#{stored} codes stored after #{stored + collisions} tries (#{collisions} collisions)."

# The same math for real code lengths.
puts
puts "For real lengths: the chance a try collides, at N links stored, is N / 62^length."
puts "Length  Codes possible     At 1 million  At 1 billion  At 10 billion  Links before a 50% chance of any collision"
[6, 7, 8].each do |n|
  possible = 62.0**n
  at = ->(links) { links >= possible ? "full" : format("%.4f%%", links / possible * 100) }
  # The birthday problem: sqrt(2 ln 2 * space) codes give even odds that two match.
  first = Math.sqrt(2 * Math.log(2) * possible)
  printf("%6d  %14.3g  %12s  %12s  %13s  %s\n", n, possible, at.call(1e6), at.call(1e9), at.call(1e10),
         first.round.to_s.reverse.scan(/\d{1,3}/).join(",").reverse)
end
