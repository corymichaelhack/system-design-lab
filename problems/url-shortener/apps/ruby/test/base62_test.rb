require "minitest/autorun"
require_relative "../lib/base62"

class Base62Test < Minitest::Test
  def test_single_digits
    assert_equal "0", Base62.encode(0)
    assert_equal "a", Base62.encode(10)
    assert_equal "Z", Base62.encode(61)
  end

  def test_carries_into_a_second_digit
    assert_equal "10", Base62.encode(62)
  end

  # The schema starts the sequence at 62^5, so this is the first real code.
  def test_first_code_from_the_sequence
    assert_equal "100000", Base62.encode(62**5)
  end

  def test_largest_seven_character_code
    assert_equal "ZZZZZZZ", Base62.encode(62**7 - 1)
  end

  def test_rejects_negative_ids
    assert_raises(ArgumentError) { Base62.encode(-1) }
  end

  def test_decode_undoes_encode
    [0, 61, 62, 62**5, 10_000_000_000, 62**7 - 1, 2**63 - 1].each do |n|
      assert_equal n, Base62.decode(Base62.encode(n))
    end
  end

  def test_decode_rejects_other_characters
    assert_raises(ArgumentError) { Base62.decode("abc-def") }
  end
end
