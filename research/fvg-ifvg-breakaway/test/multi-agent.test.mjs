import test from "node:test";
import assert from "node:assert/strict";
import {scannerAgent,regimeAgent,signalAgent,riskAgent,executionAgent} from "../src/multi-agent/agents.mjs";

test("scanner filters non-tradeable and wide-spread markets",()=>{
  const instruments=[{symbol:"PF_AUSD",tradeable:true},{symbol:"PF_BUSD",tradeable:true},{symbol:"PF_CUSD",tradeable:false}];
  const tickers=[{symbol:"PF_AUSD",last:10,bid:9.99,ask:10.01,vol24h:100},{symbol:"PF_BUSD",last:10,bid:9,ask:11,vol24h:1000}];
  assert.deepEqual(scannerAgent(instruments,tickers,{maxMarkets:5}).map(x=>x.symbol),["PF_AUSD"]);
});
test("BTC regime vetoes shorts when history is insufficient",()=>{
  const r=regimeAgent([]);
  assert.equal(r.allowShorts,false);
  assert.equal(r.status,"UNKNOWN");
});
test("signal agent refuses entry when BTC regime vetoes",()=>{
  assert.equal(signalAgent("PF_TEST",[],{allowShorts:false}).status,"REJECTED");
});
test("risk agent rejects invalid stop geometry",()=>{
  const r=riskAgent({status:"CANDIDATE",referenceEntry:100,stop:99,rewardRisk:3});
  assert.equal(r.approved,false);
});
test("execution agent never sends live orders",()=>{
  const result=executionAgent({status:"CANDIDATE",symbol:"PF_X",side:"SHORT",referenceEntry:100,stop:101},{approved:true,quantity:1,target:97});
  assert.equal(result.mode,"PAPER_ONLY");
  assert.equal(result.liveOrdersEnabled,false);
  assert.equal(result.action,"PAPER_INTENT");
});
