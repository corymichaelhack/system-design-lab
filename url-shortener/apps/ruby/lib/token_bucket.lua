-- Token bucket rate limit, run inside Redis so it's one atomic step: no other
-- command, from any app instance, runs between reading the bucket and writing it.
--
-- KEYS[1]  the client's bucket, a hash { tokens, at }
-- ARGV[1]  capacity: the most tokens a bucket holds (the burst)
-- ARGV[2]  refill rate, tokens per second
-- Returns  { 1 if allowed else 0, tokens left, seconds until the next token }
local capacity = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])

-- Redis's clock, not the app's: one clock for every instance.
local time = redis.call("TIME")
local now = tonumber(time[1]) + tonumber(time[2]) / 1000000

-- No bucket yet means a full one.
local bucket = redis.call("HMGET", KEYS[1], "tokens", "at")
local tokens = tonumber(bucket[1]) or capacity
local at = tonumber(bucket[2]) or now

-- Add what refilled since the last request, up to capacity.
tokens = math.min(capacity, tokens + math.max(0, now - at) * rate)

local allowed = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
end

redis.call("HSET", KEYS[1], "tokens", tokens, "at", now)
-- Left alone for capacity / rate seconds, a bucket is full again, the same as no
-- bucket at all, so Redis can delete it. Memory holds only recent clients.
redis.call("EXPIRE", KEYS[1], math.ceil(capacity / rate))

local wait = 0
if allowed == 0 then
  wait = (1 - tokens) / rate
end
-- Floats as strings: Redis would cut a Lua number down to an integer.
return { allowed, string.format("%.3f", tokens), string.format("%.3f", wait) }
