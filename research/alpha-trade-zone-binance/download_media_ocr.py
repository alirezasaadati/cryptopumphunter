import concurrent.futures
import hashlib
import io
from pathlib import Path

import pandas as pd
import requests
from PIL import Image
import pytesseract

ROOT = Path(__file__).resolve().parent
MANIFEST = ROOT / "media_urls.csv"
OUT = Path("output/alpha_trade_zone/media")
OUT.mkdir(parents=True, exist_ok=True)
df = pd.read_csv(MANIFEST).dropna(subset=["url"])
session = requests.Session()
session.headers.update({"User-Agent": "Mozilla/5.0 AlphaTradeZoneResearch/1.0"})

def fetch(row):
    url = str(row.url)
    name = f"{int(row.message_id)}_{int(row.media_index)}"
    path = OUT / f"{name}.jpg"
    try:
        r = requests.get(url, timeout=30, headers={"User-Agent": "Mozilla/5.0"})
        r.raise_for_status()
        path.write_bytes(r.content)
        im = Image.open(io.BytesIO(r.content)).convert("RGB")
        text = pytesseract.image_to_string(im, config="--psm 11")
        return {"message_id": int(row.message_id), "date": row.date, "media_index": int(row.media_index),
                "url": url, "file": str(path), "width": im.width, "height": im.height,
                "ocr_text": " ".join(text.split()), "status": "OK"}
    except Exception as e:
        return {"message_id": int(row.message_id), "date": row.date, "media_index": int(row.media_index),
                "url": url, "file": "", "width": "", "height": "", "ocr_text": "",
                "status": f"ERROR: {e}"}

records = []
with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
    futures = [pool.submit(fetch, row) for row in df.itertuples(index=False)]
    for f in concurrent.futures.as_completed(futures):
        records.append(f.result())
out = pd.DataFrame(records).sort_values(["date", "message_id"])
out.to_csv("output/alpha_trade_zone/media_ocr.csv", index=False)
print("MEDIA_TOTAL", len(out))
print("MEDIA_OK", int((out.status == "OK").sum()))
print("OCR_NONEMPTY", int(out.ocr_text.fillna("").str.len().gt(0).sum()))
print(out[["message_id","media_index","status","ocr_text"]].head(20).to_string(index=False))
