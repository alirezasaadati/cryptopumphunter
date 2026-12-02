import unittest
from trendline_bot import Candle, line_at, pivot_indices, make_signal


def candles_from(highs, lows, closes=None):
    if closes is None:
        closes = [(h + l) / 2 for h, l in zip(highs, lows)]
    out = []
    for i, (h, l, c) in enumerate(zip(highs, lows, closes)):
        out.append(Candle(i * 900000, c, h, l, c, 100.0, (i + 1) * 900000 - 1))
    return out


class TrendlineTests(unittest.TestCase):
    def test_line_interpolation(self):
        self.assertAlmostEqual(line_at(0, 10, 10, 20, 5), 15)

    def test_pivot_high_confirmation(self):
        cs = candles_from([1, 2, 5, 2, 1, 3, 4, 2, 1], [0.5]*9)
        pivots = pivot_indices(cs, "high", len(cs)-1)
        self.assertIn(2, pivots)
        self.assertIn(6, pivots)

    def test_no_signal_on_short_history(self):
        cs = candles_from([2]*20, [1]*20)
        self.assertIsNone(make_signal(cs, "TESTUSDT"))


if __name__ == "__main__":
    unittest.main()
