import test from "node:test";
import assert from "node:assert/strict";
import { SignalDeliveryCoordinator, isLbankLinearPerpetualTicker, getLbankFuturesCandles, getLbankFuturesUniverse, mapLimit } from "../src/index.js";
import { KST_CONFIG, calculateKstEma200, createKstEma200Signal } from "../src/kst-ema200-engine.js";

test("admin signal listing returns recent unexpired signals from Durable Object without writes",async()=>{
  const now=Date.now();
  const stored=[
    {id:"old",symbol:"PF_OLDUSD",side:"SHORT",score:80,createdAt:now-5000,expiresAt:now+60000},
    {id:"new",symbol:"PF_NEWUSD",side:"LONG",score:91,createdAt:now-1000,expiresAt:now+60000},
    {id:"expired",symbol:"PF_EXPIREDUSD",side:"SHORT",score:99,createdAt:now,expiresAt:now-1}
  ];
  const writes=[];
  const ctx={storage:{
    get:async key=>key==="active-futures-pending"?stored:undefined,
    put:async(...args)=>writes.push(args),
    delete:async()=>{}
  }};
  const env={SIGNAL_DELIVERY_AUTH_SECRET:"test-secret"};
  const coordinator=new SignalDeliveryCoordinator(ctx,env);
  const response=await coordinator.fetch(new Request("https://signal-delivery.internal/signals/list",{
    method:"POST",
    headers:{"content-type":"application/json","x-signal-delivery-secret":"test-secret"},
    body:JSON.stringify({limit:10})
  }));
  const result=await response.json();
  assert.equal(response.status,200);
  assert.deepEqual(result.signals.map(x=>x.id),["new","old"]);
  assert.equal(result.signals[0].score,91);
  assert.equal(writes.length,0);
});

test("Durable Object supplies the 60-minute expiry when a new signal omits expiresAt",async()=>{
  const state=new Map([["active-futures-pending",[]],["active-futures-trades",[]]]);
  const ctx={storage:{
    get:async key=>state.get(key),
    put:async(key,value)=>state.set(key,value),
    delete:async key=>state.delete(key),
    transaction:async callback=>{
      const draft=new Map(state);
      const tx={get:async key=>draft.get(key),put:async(key,value)=>draft.set(key,value),delete:async key=>draft.delete(key)};
      const result=await callback(tx);
      state.clear();for(const [key,value] of draft)state.set(key,value);
      return result;
    }
  }};
  const coordinator=new SignalDeliveryCoordinator(ctx,{SIGNAL_DELIVERY_AUTH_SECRET:"test-secret"});
  const now=Date.now();
  const signal={id:"missing-expiry",symbol:"PF_TESTUSD",side:"LONG",entry:100,stop:98,target1:103,target2:105,target3:107,score:68,createdAt:now};
  const response=await coordinator.fetch(new Request("https://signal-delivery.internal/signals/register",{
    method:"POST",headers:{"content-type":"application/json","x-signal-delivery-secret":"test-secret"},
    body:JSON.stringify({signals:[signal]})
  }));
  const result=await response.json();
  assert.equal(response.status,200);
  assert.equal(result.signals.length,1);
  assert.ok(result.signals[0].expiresAt>now);
  assert.ok(result.signals[0].expiresAt<=now+61*60*1000);
  const list=await coordinator.fetch(new Request("https://signal-delivery.internal/signals/list",{
    method:"POST",headers:{"content-type":"application/json","x-signal-delivery-secret":"test-secret"},body:"{}"
  }));
  assert.deepEqual((await list.json()).signals.map(x=>x.id),["missing-expiry"]);
});

test("open trade older than four hours still blocks a fresh signal for the same symbol and side",async()=>{
  const oldTrade={id:"old-trade",signalId:"old-signal",symbol:"PF_TESTUSD",side:"LONG",status:"OPEN",
    createdAt:new Date(Date.now()-5*60*60*1000).toISOString()};
  const state=new Map([["active-futures-pending",[]],["active-futures-trades",[oldTrade]]]);
  const ctx={storage:{
    get:async key=>state.get(key),
    put:async(key,value)=>state.set(key,value),
    delete:async key=>state.delete(key),
    transaction:async callback=>{
      const draft=new Map(state);
      const tx={get:async key=>draft.get(key),put:async(key,value)=>draft.set(key,value),delete:async key=>draft.delete(key)};
      const result=await callback(tx);
      state.clear();for(const [key,value] of draft)state.set(key,value);
      return result;
    }
  }};
  const coordinator=new SignalDeliveryCoordinator(ctx,{SIGNAL_DELIVERY_AUTH_SECRET:"test-secret"});
  const now=Date.now();
  const signal={id:"fresh-after-old-trade",symbol:"PF_TESTUSD",side:"LONG",entry:100,stop:98,target1:103,target2:105,target3:107,score:68,createdAt:now,expiresAt:now+3600000};
  const response=await coordinator.fetch(new Request("https://signal-delivery.internal/signals/register",{
    method:"POST",headers:{"content-type":"application/json","x-signal-delivery-secret":"test-secret"},
    body:JSON.stringify({signals:[signal]})
  }));
  const result=await response.json();
  assert.equal(response.status,200);
  assert.equal(result.signals.length,0);
});


test("admin signal listing endpoint rejects requests without the Durable Object secret",async()=>{
  const coordinator=new SignalDeliveryCoordinator({storage:{get:async()=>[]}}, {SIGNAL_DELIVERY_AUTH_SECRET:"test-secret"});
  const response=await coordinator.fetch(new Request("https://signal-delivery.internal/signals/list",{
    method:"POST",
    headers:{"content-type":"application/json"},
    body:"{}"
  }));
  assert.equal(response.status,401);
});


test("LBank universe is dynamically discovered and not truncated by a fixed symbol count",async()=>{
  const originalFetch=globalThis.fetch;
  const tickers=Array.from({length:30},(_,i)=>({s:`TEST${String(i).padStart(2,"0")}USDT`,c:String(100+i),u:String(10_000_000+i),p:"0.01",f:"0.0001"}));
  const contracts=tickers.map(t=>({symbol:t.s,category:"linear",state:1,status:"online"}));
  globalThis.fetch=async(url,options)=>{
    assert.match(String(url),/openapi\.lbank\.com\/api\/v3\/market\//);
    assert.equal(JSON.parse(options.body).category,"linear");
    return new Response(JSON.stringify({code:200,data:{list:String(url).endsWith("tickers-full")?tickers:contracts}}),{status:200});
  };
  try{
    const universe=await getLbankFuturesUniverse();
    assert.equal(universe.length,30);
    assert.equal(universe[0].symbol,"TEST29USDT");
    assert.equal(universe[0].exchange,"LBank");
  }finally{globalThis.fetch=originalFetch;}
});

test("mapLimit stops assigning new symbols when the safe time budget ends",async()=>{
  const processed=[];
  const results=await mapLimit([1,2,3,4],1,async value=>{
    processed.push(value);
    return value;
  },()=>processed.length<2);
  assert.deepEqual(processed,[1,2]);
  assert.deepEqual(results.slice(0,2),[1,2]);
  assert.equal(results[2],undefined);
  assert.equal(results[3],undefined);
});

test("LBank ticker filter accepts only liquid USDT linear perpetuals",()=>{
  assert.equal(isLbankLinearPerpetualTicker({s:"BTCUSDT",c:"50000",u:"8000000"}),true);
  assert.equal(isLbankLinearPerpetualTicker({s:"BTCUSD",c:"50000",u:"8000000"}),false);
  assert.equal(isLbankLinearPerpetualTicker({s:"BTCUSDT",c:"50000",u:"1000000"}),false);
  assert.equal(isLbankLinearPerpetualTicker({s:"BTCUSDT",c:"0",u:"8000000"}),false);
});

test("ATR rejects insufficient candles and calculates positive volatility",()=>{
  assert.equal(calculateAtr(makeCandles().slice(0,10),14),null);
  assert.ok(calculateAtr(makeCandles(),14)>0);
});





















test("LBank candle loader excludes the currently forming Mark Price candle",async()=>{
  const originalFetch=globalThis.fetch;
  const now=Date.now(),hour=60*60*1000;
  globalThis.fetch=async(url,options)=>{
    assert.match(String(url),/openapi\.lbank\.com\/api\/v3\/market\/kline/);
    const body=JSON.parse(options.body);
    assert.equal(body.category,"linear");
    assert.equal(body.symbol,"TESTUSDT");
    return new Response(JSON.stringify({code:200,data:{list:[
      {timestamp:String(now-3*hour),open:"100",high:"102",low:"99",close:"101",qty:"20"},
      {timestamp:String(now-2*hour),open:"101",high:"103",low:"100",close:"102",qty:"30"},
      {timestamp:String(now-hour/2),open:"102",high:"104",low:"101",close:"103",qty:"40"}
    ]}}),{status:200});
  };
  try{
    const candles=await getLbankFuturesCandles("TESTUSDT","1h");
    assert.deepEqual(candles.map(x=>x.close),[101,102]);
  }finally{globalThis.fetch=originalFetch;}
});

test("entry drift filter rejects a stale candle-close entry",()=>{
  const {ticker,oneHour,fifteenMinute}=makeSetup("LONG");
  const ema20=oneHour.slice(-20).reduce((a,c)=>a+c.close,0)/20;
  const atr=calculateAtr(oneHour,14);
  const result=evaluateFuturesEntryFilters({
    ticker:{...ticker,last:ticker.last*1.01},candles1h:oneHour,candles15m:fifteenMinute,
    side:"LONG",referencePrice:oneHour.at(-1).close,ema20,atr
  });
  assert.equal(result.ok,false);
  assert.match(result.rejected,/Live price is too far from the analytical reference/);
});

test("late-entry filter rejects an overextended price versus hourly EMA20",()=>{
  const {ticker,oneHour,fifteenMinute}=makeSetup("LONG");
  const ema20=oneHour.slice(-20).reduce((a,c)=>a+c.close,0)/20;
  const atr=calculateAtr(oneHour,14);
  const result=evaluateFuturesEntryFilters({
    ticker:{...ticker,last:ema20+atr*4.5},candles1h:oneHour,candles15m:fifteenMinute,
    side:"LONG",referencePrice:ema20+atr*4,ema20,atr
  });
  assert.equal(result.ok,false);
  assert.match(result.rejected,/Entry is too late; price is too far from EMA20/);
});

test("opposite 15m momentum is diagnostic and does not suppress a candidate",()=>{
  const {ticker,oneHour,fifteenMinute}=makeSetup("LONG");
  const altered=fifteenMinute.map(c=>({...c}));
  altered[altered.length-1].open=altered.at(-1).close+0.5;
  const ema20=oneHour.slice(-20).reduce((a,c)=>a+c.close,0)/20;
  const atr=calculateAtr(oneHour,14);
  const result=evaluateFuturesEntryFilters({
    ticker,candles1h:oneHour,candles15m:altered,side:"LONG",
    referencePrice:oneHour.at(-1).close,ema20,atr
  });
  assert.equal(result.ok,true);
  assert.equal(result.momentumConfirmed,false);
});

test("missing 15m pullback is diagnostic and does not suppress a candidate",()=>{
  const {ticker,oneHour}=makeSetup("LONG");
  const altered=makeCandles({count:120,slope:0.1,base:100}).map(c=>({...c,low:c.close-0.001}));
  const priorEma9=testEma(altered.slice(0,-1).map(c=>c.close),9);
  altered.at(-1).close=priorEma9+0.05;
  altered.at(-1).open=priorEma9+0.02;
  const ema20=oneHour.slice(-20).reduce((a,c)=>a+c.close,0)/20;
  const atr=calculateAtr(oneHour,14);
  const result=evaluateFuturesEntryFilters({
    ticker,candles1h:oneHour,candles15m:altered,side:"LONG",
    referencePrice:oneHour.at(-1).close,ema20,atr
  });
  assert.equal(result.ok,true);
  assert.equal(result.pullbackConfirmed,false);
});

test("active KST engine requires 200 closed hourly candles and exposes its configured EMA200/KST model", () => {
  const candles = Array.from({ length: 200 }, (_, i) => ({
    time: i * 3600000, open: 100 + i, high: 101 + i, low: 99 + i, close: 100 + i, volume: 10
  }));
  assert.equal(KST_CONFIG.emaLength, 200);
  assert.equal(KST_CONFIG.timeframe, "1h");
  assert.equal(calculateKstEma200(candles).ready, true);
  assert.equal(calculateKstEma200(candles.slice(0, 199)).ready, false);
  assert.equal(createKstEma200Signal({ symbol: "TESTUSDT", exchange: "LBank" }, candles), null);
});
