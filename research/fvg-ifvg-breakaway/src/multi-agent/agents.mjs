// Deterministic, read-only multi-agent research pipeline. No exchange order endpoints.
export function scannerAgent(instruments, tickers, {maxMarkets=25,minVolume24h=0,maxSpreadPct=0.35}={}) {
  const bySymbol=new Map(tickers.map(t=>[t.symbol,t]));
  return instruments.filter(x=>x.tradeable!==false && /^PF_/.test(x.symbol||""))
    .map(ins=>{
      const t=bySymbol.get(ins.symbol)||{};
      const last=Number(t.last), bid=Number(t.bid), ask=Number(t.ask);
      const volume=Number(t.vol24h ?? t.volume24h ?? t.volume);
      const spreadPct=last>0&&bid>0&&ask>0?(ask-bid)/last*100:null;
      return {symbol:ins.symbol,last,bid,ask,volume24h:Number.isFinite(volume)?volume:null,spreadPct,
        eligible:last>0&&(spreadPct===null||spreadPct<=maxSpreadPct)&&(!Number.isFinite(volume)||volume>=minVolume24h)};
    }).filter(x=>x.eligible)
    .sort((a,b)=>(b.volume24h??0)-(a.volume24h??0)).slice(0,maxMarkets);
}

export function regimeAgent(btcCandles) {
  const groups=new Map();
  for(const candle of btcCandles){
    const bucket=Math.floor(candle.time/(4*60*60*1000))*(4*60*60*1000);
    const group=groups.get(bucket)||{time:bucket,open:candle.open,high:candle.high,low:candle.low,close:candle.close,count:0};
    group.high=Math.max(group.high,candle.high);group.low=Math.min(group.low,candle.low);group.close=candle.close;group.count++;
    groups.set(bucket,group);
  }
  const bars=[...groups.values()].filter(x=>x.count===16).sort((a,b)=>a.time-b.time);
  if(bars.length<51)return {status:"UNKNOWN",allowShorts:false,reason:"Insufficient completed 4h BTC candles."};
  const k=2/51;let ema=bars[0].close;
  const emas=[ema];
  for(let i=1;i<bars.length;i++){ema=bars[i].close*k+ema*(1-k);emas.push(ema);}
  const last=bars.at(-1),prev=emas.at(-2);
  const bearish=last.close<ema&&ema<prev;
  return {status:bearish?"BEARISH":last.close>ema&&ema>prev?"BULLISH":"NEUTRAL",
    allowShorts:bearish,btcClose:last.close,ema50:ema,emaFalling:ema<prev,
    reason:bearish?"BTC 4h close below a falling EMA50.":"BTC 4h regime does not confirm shorts."};
}

export function signalAgent(symbol,candles,regime) {
  if(!regime.allowShorts)return {symbol,status:"REJECTED",reason:"BTC regime agent vetoed short entries."};
  if(candles.length<60)return {symbol,status:"REJECTED",reason:"Insufficient 15m candle history."};
  const n=candles.length;
  const tr=candles.map((x,i)=>i?Math.max(x.high-x.low,Math.abs(x.high-candles[i-1].close),Math.abs(x.low-candles[i-1].close)):x.high-x.low);
  const atr=tr.slice(-14).reduce((s,x)=>s+x,0)/14;
  const zones=[];
  for(let i=Math.max(2,n-100);i<n-1;i++){
    const left=candles[i-2],right=candles[i];
    if(right.high<left.low)zones.push({top:left.low,bottom:right.high,created:i,breakAt:null});
  }
  for(const z of zones){
    for(let i=z.created+1;i<n;i++){
      const x=candles[i],p=candles[i-1];
      const body=x.open-x.close;
      if(z.breakAt===null&&x.close<z.bottom&&p.close>=z.bottom&&body>=1.0*atr){z.breakAt=i;continue;}
      if(z.breakAt!==null){
        if(i-z.breakAt>8)break;
        const retest=x.high>=z.bottom&&x.low<=z.top;
        const rejection=x.close<z.bottom&&x.close<x.open&&body>=0.5*atr;
        if(i>z.breakAt&&retest&&rejection){
          return {symbol,status:"CANDIDATE",side:"SHORT",signalTime:new Date(x.time+900000).toISOString(),
            referenceEntry:x.close,zone:{top:z.top,bottom:z.bottom},atr,stop:z.top+1.25*atr,rewardRisk:3,
            source:"FVG breakdown + retest/rejection; research hypothesis, not validated live signal."};
        }
      }
    }
  }
  return {symbol,status:"NO_SETUP",reason:"No completed FVG breakdown/retest/rejection setup."};
}

export function riskAgent(signal,{maxRiskPct=0.5,maxSpreadPct=0.35,maxOpenPositions=3,openPositions=0,equity=10000}={}) {
  if(signal.status!=="CANDIDATE")return {approved:false,reason:"No candidate signal."};
  if(openPositions>=maxOpenPositions)return {approved:false,reason:"Open-position limit reached."};
  if(!Number.isFinite(signal.referenceEntry)||!Number.isFinite(signal.stop)||signal.stop<=signal.referenceEntry)
    return {approved:false,reason:"Invalid short entry/stop geometry."};
  const riskPerUnit=signal.stop-signal.referenceEntry;
  const riskBudget=equity*maxRiskPct/100;
  const quantity=riskBudget/riskPerUnit;
  return {approved:true,riskBudget,maxRiskPct,quantity,notional:quantity*signal.referenceEntry,
    target:signal.referenceEntry-riskPerUnit*signal.rewardRisk,
    note:"Risk sizing is illustrative; funding, fees, slippage and contract specifications are not yet included."};
}

export function executionAgent(signal,risk) {
  if(!risk.approved)return {mode:"PAPER_ONLY",action:"NO_TRADE",reason:risk.reason};
  return {mode:"PAPER_ONLY",action:"PAPER_INTENT",symbol:signal.symbol,side:signal.side,
    referenceEntry:signal.referenceEntry,stop:signal.stop,target:risk.target,quantity:risk.quantity,
    liveOrdersEnabled:false,reason:"Research-stage paper intent only; no exchange order was sent."};
}
