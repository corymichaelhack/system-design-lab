# Turns a numeric row id into a short code, as CONTRACT.md specifies.
# Every implementation must use this exact alphabet and digit order,
# so the same id always gives the same code in every language.
module Base62
  ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".freeze

  def self.encode(n)
    raise ArgumentError, "id must be a non-negative integer" unless n.is_a?(Integer) && n >= 0
    return ALPHABET[0] if n.zero?

    digits = +""
    while n.positive?
      n, remainder = n.divmod(62)
      digits << ALPHABET[remainder]
    end
    digits.reverse # we built it least significant digit first
  end
end
