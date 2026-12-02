import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent))
from trendline_retest import target_price, net_margin_return

def test_long_target_is_30_percent_net_margin_under_cost_assumptions():
    entry = 100.0
    target = target_price("LONG", entry)
    assert abs(net_margin_return("LONG", entry, target) - 0.30) < 1e-10

def test_short_target_is_30_percent_net_margin_under_cost_assumptions():
    entry = 100.0
    target = target_price("SHORT", entry)
    assert abs(net_margin_return("SHORT", entry, target) - 0.30) < 1e-10

def test_long_and_short_pnl_signs():
    assert net_margin_return("LONG", 100, 99) < 0
    assert net_margin_return("SHORT", 100, 101) < 0
