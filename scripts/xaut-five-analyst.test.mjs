import test from "node:test";
import assert from "node:assert/strict";
import { analyzeXautEnsemble } from "../experimental/xaut-multi-agent.mjs";
function candles(n,step,base,drift=0){return Array.from({length:n},(_,i)=>{const close=base+drift*i+Math.sin(i/4)*.03,open=close-Math.sin(i)*.01;return{time:1700000000000+i*step,open,high:Math.max(open,close)+.04,low:Math.min(open,close)-.04,close,volume:100+i%9};});}
test("five analyst decision returns safe action and five diagnostics",()=>{const r=analyzeXautEnsemble({h1:candles(180,3600000,3000,.1),m15:candles(720,900000,3000,.025),h4:candles(100,14400000,3000,.35)});assert.equal(r.analysts.length,5);assert.ok(["LONG","SHORT","NO_TRADE"].includes(r.decision));});
test("malformed candles are rejected",()=>{const h1=candles(100,3600000,3000),m15=candles(100,900000,3000);m15[20].time=m15[19].time;assert.throws(()=>analyzeXautEnsemble({h1,m15}),/invalid or unordered/);});
