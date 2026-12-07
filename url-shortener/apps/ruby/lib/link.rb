# What a redirect needs to know about a code: where it goes, and for how many more
# seconds that answer stays true. Until the link expires, or, for an answer from
# the Redis cache, until that cache entry does (its TTL never outlives the link).
# Float::INFINITY: the link never expires. The app caps the edge's TTL with it, so
# the edge can't keep redirecting a link after it has expired.
Link = Data.define(:long_url, :expires_in) do
  # From UrlStore#lookup's { long_url:, expires_at: } (or nil).
  def self.from(found, now:)
    return nil unless found

    expires_at = found[:expires_at]
    new(long_url: found[:long_url], expires_in: expires_at ? expires_at - now : Float::INFINITY)
  end
end
