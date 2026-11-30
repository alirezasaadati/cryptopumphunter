import test from "node:test";
import assert from "node:assert/strict";
import { analyzeXautEnsemble, XAUT_ENSEMBLE_DEFAULTS } from "../experimental/xaut-multi-agent.mjs";

function candles(n, interval, base, drift = 0) {
  return Array.from({length:n}, (_,i) => {
    const close = base + drift*i + Math.sin(i/4)*0.03;
    const open = close - Math.sin(i)*0.01;
    return {time:1700000000000+i*interval,open,high:Math.max(open,close)+0.04,low:Math.min(open,close)-0.04,close,volume:100+(i%9)};
  });
}

test("ensemble exposes five independent analysts and a no-trade-safe decision", () => {
  const out = analyzeXautEnsemble({
    h1: candles(180,3600000,3000,0.1),
    m15: candles(720,900000,3000,0.025),
    h4: candles(100,14400000,3000,0.35),
  });
  assert.equal(out.analysts.length,5);
  assert.ok(["LONG","SHORT","NO_TRADE"].includes(out.decision));
  assert.equal(out.symbol,"PF_XAUTUSD");
});

test("ensemble defaults are conservative", () => {
  assert.equal(XAUT_ENSEMBLE_DEFAULTS.minConsensus,3);
  assert.equal(XAUT_ENSEMBLE_DEFAULTS.minDecisionScore,72);
});

test("malformed data is rejected", () => {
  const h1=candles(100,3600000,3000);
  const m15=candles(100,900000,3000);
  m15[10].time=m15[9].time;
  assert.throws(()=>analyzeXautEnsemble({h1,m15}),/invalid or unordered/);
});
