// Shared deterministic fixtures for Price Action engine tests.
// Extracted verbatim from price-action-engine.test.mjs; candle values and timestamps unchanged.

export function flatCandles(n=100, price=100, step=900000) {
  return Array.from({length:n},(_,i)=>({
    time:i*step, open:price, high:price+0.2, low:price-0.2, close:price, volume:100
  }));
}

export function structuralCandles({breakout=false}={}) {
  const data=flatCandles(40,100,3600000);
  const set=(i,{open=100,high=100.2,low=99.8,close=100}={})=>{
    data[i]={time:i*3600000,open,high,low,close,volume:100};
  };
  // Three confirmed pivot highs and lows: HH + HL structure.
  set(10,{open:100,high:101,low:99.9,close:100.4});
  set(15,{open:99.8,high:100.1,low:99,close:100});
  set(20,{open:100,high:100.8,low:99.9,close:100.3});
  set(25,{open:99.9,high:100.1,low:99.2,close:100});
  set(30,{open:100,high:101.2,low:99.9,close:100.5});
  set(35,{open:99.9,high:100.1,low:99.4,close:100});
  set(38,{open:100.8,high:101.1,low:100.6,close:breakout?101.1:101});
  set(39,{open:breakout?101.4:101,high:breakout?101.8:101.5,low:100.9,close:breakout?101.6:101.4});
  return data;
}

export function triggerCandles(last, previous={open:100,high:100.1,low:99.9,close:100}) {
  const data=flatCandles(40,100,900000);
  data[38]={time:40*3600000+38*900000,...previous,volume:100};
  data[39]={time:40*3600000+39*900000,...last,volume:100};
  return data;
}

export const fourHour=flatCandles(40,100,14400000);

export function mirrorCandles(data) {
  return data.map(c=>({
    ...c, open:200-c.open, high:200-c.low, low:200-c.high, close:200-c.close
  }));
}

export function delayedBreakoutCandles() {
  const data=structuralCandles();
  data[38]={time:38*3600000,open:101.1,high:101.4,low:100.9,close:101.3,volume:100};
  data[39]={time:39*3600000,open:101.3,high:101.8,low:101.1,close:101.6,volume:100};
  return data;
}

export function breakoutFollowedByNewPivotCandles() {
  const data=structuralCandles();
  for (let i=40;i<46;i++) data.push({time:i*3600000,open:101.5,high:101.7,low:101.2,close:101.5,volume:100});
  // The breakout is at candle 42 through the previously confirmed 101.2 swing high.
  data[41]={time:41*3600000,open:101,high:101.1,low:100.8,close:101,volume:100};
  data[42]={time:42*3600000,open:101.1,high:101.6,low:101,close:101.5,volume:100};
  // A higher pivot forms AFTER the breakout; it must not replace the level
  // against which candle 42 is evaluated.
  data[43]={time:43*3600000,open:102,high:103,low:101.8,close:102.5,volume:100};
  data[44]={time:44*3600000,open:102.5,high:102.7,low:101.9,close:102.1,volume:100};
  data[45]={time:45*3600000,open:102.1,high:102.4,low:101.8,close:102,volume:100};
  return data;
}
