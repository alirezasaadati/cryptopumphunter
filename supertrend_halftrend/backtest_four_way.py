#!/usr/bin/env python3
"""Four-way Supertrend + HalfTrend comparison; closed-bar, next-open entries."""
import argparse, json
from pathlib import Path
import numpy as np
import pandas as pd

ATR_PERIOD=10
SUPERTREND_MULT=3.0
HALFTREND_AMPLITUDE=2
HALFTREND_CHANNEL_DEV=2.0
STOP_ATR=1.5
LEVERAGE=10.0
FEE_PER_SIDE=0.0004
SLIPPAGE_PER_SIDE=0.0002
TARGET_NET_MARGIN=0.30
ROUND_TRIP_COST=2*(FEE_PER_SIDE+SLIPPAGE_PER_SIDE)
TARGET_PRICE_MOVE=TARGET_NET_MARGIN/LEVERAGE+ROUND_TRIP_COST

def atr(df, period=ATR_PERIOD):
    prev=df.close.shift(1)
    tr=pd.concat([(df.high-df.low),(df.high-prev).abs(),(df.low-prev).abs()],axis=1).max(axis=1)
    return tr.ewm(alpha=1/period,adjust=False,min_periods=period).mean()

def supertrend(df):
    a=atr(df)
    hl2=(df.high+df.low)/2
    upper=hl2+SUPERTREND_MULT*a
    lower=hl2-SUPERTREND_MULT*a
    fu=upper.to_numpy(copy=True); fl=lower.to_numpy(copy=True)
    c=df.close.to_numpy()
    direction=np.ones(len(df),dtype=int)
    for i in range(1,len(df)):
        if np.isnan(fu[i-1]) or np.isnan(fl[i-1]) or np.isnan(a.iloc[i]):
            direction[i]=direction[i-1]
            continue
        if upper.iloc[i] < fu[i-1] or c[i-1] > fu[i-1]: fu[i]=upper.iloc[i]
        else: fu[i]=fu[i-1]
        if lower.iloc[i] > fl[i-1] or c[i-1] < fl[i-1]: fl[i]=lower.iloc[i]
        else: fl[i]=fl[i-1]
        if direction[i-1] == -1:
            direction[i]=1 if c[i] > fu[i] else -1
        else:
            direction[i]=-1 if c[i] < fl[i] else 1
    return pd.Series(direction,index=df.index), a

def halftrend(df, amplitude=HALFTREND_AMPLITUDE):
    hi=df.high.rolling(amplitude,min_periods=amplitude).max().to_numpy()
    lo=df.low.rolling(amplitude,min_periods=amplitude).min().to_numpy()
    hma=df.high.rolling(amplitude,min_periods=amplitude).mean().to_numpy()
    lma=df.low.rolling(amplitude,min_periods=amplitude).mean().to_numpy()
    high=df.high.to_numpy(); low=df.low.to_numpy(); close=df.close.to_numpy()
    state=np.ones(len(df),dtype=int) # +1 bullish, -1 bearish
    trend=0; next_trend=0
    max_low=low[0] if len(low) else np.nan
    min_high=high[0] if len(high) else np.nan
    for i in range(1,len(df)):
        if np.isnan(hi[i]) or np.isnan(lo[i]) or np.isnan(hma[i]) or np.isnan(lma[i]):
            state[i]=1 if trend==0 else -1
            continue
        if next_trend==1:
            max_low=max(lo[i],max_low)
            if hma[i] < max_low and close[i] < low[i-1]:
                trend=1
                next_trend=0
                min_high=hi[i]
        else:
            min_high=min(hi[i],min_high)
            if lma[i] > min_high and close[i] > high[i-1]:
                trend=0
                next_trend=1
                max_low=lo[i]
        state[i]=1 if trend==0 else -1
    return pd.Series(state,index=df.index)

def prepare(df):
    df=df.copy()
    df["timestamp"]=pd.to_datetime(df.timestamp,utc=True)
    df=df.sort_values("timestamp").drop_duplicates("timestamp").reset_index(drop=True)
    st,a=supertrend(df)
    ht=halftrend(df)
    df["atr"]=a
    df["st"]=st
    df["ht"]=ht
    df["st_flip"]=df.st.ne(df.st.shift(1))
    df["ht_flip"]=df.ht.ne(df.ht.shift(1))
    return df

def build_signals(df, strict):
    if strict:
        long=(df.st==1)&(df.ht==1)&df.st_flip&df.ht_flip
        short=(df.st==-1)&(df.ht==-1)&df.st_flip&df.ht_flip
    else:
        long=(df.ht==1)&df.ht_flip&(df.st==1)
        short=(df.ht==-1)&df.ht_flip&(df.st==-1)
    return long.fillna(False).to_numpy(),short.fillna(False).to_numpy()

def simulate_symbol(df,symbol,tf,mode):
    strict=(mode=="strict")
    longs,shorts=build_signals(df,strict)
    out=[]; i=1; n=len(df)
    while i<n-1:
        side=1 if longs[i] else (-1 if shorts[i] else 0)
        if side==0 or not np.isfinite(df.atr.iloc[i]) or df.atr.iloc[i]<=0:
            i+=1; continue
        entry_i=i+1
        entry=float(df.open.iloc[entry_i])
        risk=STOP_ATR*float(df.atr.iloc[i])
        if risk<=0 or entry<=0:
            i+=1; continue
        stop=entry-side*risk
        target=entry*(1+side*TARGET_PRICE_MOVE)
        exit_i=None; exit_price=None; result=None
        for k in range(entry_i,n):
            hi=float(df.high.iloc[k]); lo=float(df.low.iloc[k])
            stop_hit=(lo<=stop) if side==1 else (hi>=stop)
            target_hit=(hi>=target) if side==1 else (lo<=target)
            if stop_hit:
                exit_i=k; exit_price=stop; result="SL"; break
            if target_hit:
                exit_i=k; exit_price=target; result="TP"; break
        if exit_i is None:
            exit_i=n-1; exit_price=float(df.close.iloc[-1]); result="EOD"
        gross=side*(exit_price-entry)/entry
        net=(gross-ROUND_TRIP_COST)*LEVERAGE
        out.append({"symbol":symbol,"timeframe":tf,"mode":mode,
            "side":"LONG" if side==1 else "SHORT",
            "signal_time":df.timestamp.iloc[i].isoformat(),
            "entry_time":df.timestamp.iloc[entry_i].isoformat(),
            "exit_time":df.timestamp.iloc[exit_i].isoformat(),
            "entry":entry,"exit":exit_price,"stop":stop,"target":target,
            "exit_reason":result,"gross_price_return_pct":gross*100,
            "net_margin_return_pct":net*100})
        i=exit_i+1
    return out

def metrics(trades):
    if not trades:
        return {"trades":0,"wins":0,"losses":0,"win_rate_pct":0.0,
                "avg_net_margin_pct":0.0,"sum_net_margin_pct":0.0,
                "max_drawdown_points":0.0,"long":{},"short":{}}
    d=pd.DataFrame(trades)
    def part(x):
        if x.empty: return {"trades":0,"wins":0,"losses":0,"win_rate_pct":0.0,"avg_net_margin_pct":0.0,"sum_net_margin_pct":0.0}
        wins=int((x.exit_reason=="TP").sum())
        return {"trades":len(x),"wins":wins,"losses":int((x.exit_reason=="SL").sum()),
                "win_rate_pct":round(wins/len(x)*100,2),
                "avg_net_margin_pct":round(x.net_margin_return_pct.mean(),3),
                "sum_net_margin_pct":round(x.net_margin_return_pct.sum(),3)}
    d=d.sort_values("exit_time")
    eq=d.net_margin_return_pct.cumsum()
    peak=eq.cummax()
    dd=float((peak-eq).max()) if len(eq) else 0.0
    return {"trades":len(d),"wins":int((d.exit_reason=="TP").sum()),
        "losses":int((d.exit_reason=="SL").sum()),
        "open_at_end":int((d.exit_reason=="EOD").sum()),
        "win_rate_pct":round((d.exit_reason=="TP").mean()*100,2),
        "avg_net_margin_pct":round(d.net_margin_return_pct.mean(),3),
        "sum_net_margin_pct":round(d.net_margin_return_pct.sum(),3),
        "max_drawdown_points":round(dd,3),
        "long":part(d[d.side=="LONG"]),"short":part(d[d.side=="SHORT"])}

def resample_ohlcv(raw, minutes):
    """Aggregate complete UTC 15m candles into higher-timeframe candles."""
    x=raw.copy()
    x["timestamp"]=pd.to_datetime(x.timestamp,utc=True)
    x=x.sort_values("timestamp").set_index("timestamp")
    rule=f"{minutes}min"
    expected=minutes//15
    agg=x.resample(rule,origin="epoch",closed="left",label="left").agg(
        open=("open","first"),high=("high","max"),low=("low","min"),
        close=("close","last"),volume=("volume","sum"),count=("close","count"))
    agg=agg[agg["count"]==expected].drop(columns=["count"]).dropna().reset_index()
    return agg

def main():
    p=argparse.ArgumentParser()
    p.add_argument("--data-dir",default="data")
    p.add_argument("--output",default="trades_supertrend_halftrend.csv")
    p.add_argument("--summary",default="summary_supertrend_halftrend.json")
    a=p.parse_args()
    root=Path(a.data_dir)
    universe=json.loads((root/"universe_current.json").read_text())
    all_trades=[]; summaries={}
    configs=[("15m","strict",15),("15m","normal",15),
             ("5m","strict",5),("5m","normal",5),
             ("30m","strict",30),("45m","strict",45),("1h","strict",60)]
    for tf,mode,minutes in configs:
        name=f"{tf}_{mode}"
        subset=[]
        for item in universe:
            if minutes in (30,45,60):
                source=root/f'{item["file_symbol"]}_15m.csv'
                if not source.exists():
                    print(f"SKIP missing {source}",flush=True); continue
                raw=pd.read_csv(source)
                raw=resample_ohlcv(raw,minutes)
            else:
                path=root/f'{item["file_symbol"]}_{tf}.csv'
                if not path.exists():
                    print(f"SKIP missing {path}",flush=True); continue
                raw=pd.read_csv(path)
            if len(raw)<100:
                print(f"SKIP short history {item['symbol']} {tf}: {len(raw)}",flush=True); continue
            df=prepare(raw)
            trades=simulate_symbol(df,item["symbol"],tf,mode)
            subset.extend(trades)
        summaries[name]=metrics(subset)
        all_trades.extend(subset)
        print(name,json.dumps(summaries[name],ensure_ascii=False),flush=True)
    pd.DataFrame(all_trades).to_csv(a.output,index=False)
    summary={"settings":{"universe":"current top 15 crypto perpetuals by 24h quote volume plus BTC separately",
        "timeframes":"5m/15m native Kraken candles; 30m/45m/1h aggregated from complete UTC 15m candles",
        "supertrend_atr_period":ATR_PERIOD,"supertrend_multiplier":SUPERTREND_MULT,
        "halftrend_amplitude":HALFTREND_AMPLITUDE,"halftrend_channel_deviation":HALFTREND_CHANNEL_DEV,
        "stop_atr_multiple":STOP_ATR,"leverage":LEVERAGE,
        "fee_per_side_pct":FEE_PER_SIDE*100,"slippage_per_side_pct":SLIPPAGE_PER_SIDE*100,
        "target_net_margin_pct":TARGET_NET_MARGIN*100,"target_price_move_pct":TARGET_PRICE_MOVE*100,
        "entry":"next candle open after closed-bar signal","same_candle_tie":"stop first",
        "btc_filter":"none","overlap":"one trade per symbol"},
        "universe":universe,"results":summaries,
        "caveats":["Current 24h-volume universe creates survivorship/universe-selection bias.",
        "30m/45m/1h candles are aggregated from complete 15m candles using UTC-aligned buckets.",
        "Returns are per-trade margin returns summed, not compounded portfolio growth.",
        "No funding, liquidation, portfolio margin, or exchange fill simulation.",
        "HalfTrend is implemented as the documented amplitude-based state machine; verify parity against the chosen TradingView script before live use."]}
    Path(a.summary).write_text(json.dumps(summary,indent=2,ensure_ascii=False))
    print("WROTE",a.output,a.summary,flush=True)

if __name__=="__main__": main()
