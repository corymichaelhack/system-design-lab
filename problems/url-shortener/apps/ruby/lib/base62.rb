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

  # The number a code stands for: encode's inverse. Used to look at codes (how
  # close together they are), never to find a link: the code column is the key.
  def self.decode(code)
    code.each_char.reduce(0) do |n, char|
      digit = ALPHABET.index(char) or raise ArgumentError, "not a base62 character: #{char.inspect}"
      n * 62 + digit
    end
  end
end
