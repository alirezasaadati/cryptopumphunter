import concurrent.futures
import io
from pathlib import Path

import pandas as pd
import requests
from PIL import Image, ImageFile
import pytesseract

ROOT = Path(__file__).resolve().parent
MANIFEST = ROOT / "media_urls.csv"
OUT = Path("output/alpha_trade_zone/media")
OUT.mkdir(parents=True, exist_ok=True)
Image.MAX_IMAGE_PIXELS = 30_000_000
ImageFile.LOAD_TRUNCATED_IMAGES = True

df = pd.read_csv(MANIFEST).dropna(subset=["url"])
MAX_BYTES = 20 * 1024 * 1024
MAX_SIDE = 2600

def fetch(row):
    url = str(row.url)
    name = f"{int(row.message_id)}_{int(row.media_index)}"
    path = OUT / f"{name}.jpg"
    base = {"message_id": int(row.message_id), "date": row.date,
            "media_index": int(row.media_index), "url": url}
    try:
        # Bound both connection and read time; reject unexpectedly large files.
        with requests.get(url, timeout=(8, 18), headers={"User-Agent": "Mozilla/5.0 AlphaTradeZoneResearch/1.0"}, stream=True) as r:
            r.raise_for_status()
            chunks, total = [], 0
            for chunk in r.iter_content(256 * 1024):
                if not chunk:
                    continue
                total += len(chunk)
                if total > MAX_BYTES:
                    raise ValueError(f"image exceeds {MAX_BYTES} bytes")
                chunks.append(chunk)
        raw = b"".join(chunks)
        im = Image.open(io.BytesIO(raw))
        im.load()
        im = im.convert("RGB")
        im.thumbnail((MAX_SIDE, MAX_SIDE))
        im.save(path, format="JPEG", quality=88)
        # Tesseract gets a hard per-image timeout, so one pathological image
        # cannot hold the entire Actions job indefinitely.
        text = pytesseract.image_to_string(im, config="--psm 11", timeout=15)
        return {**base, "file": str(path), "width": im.width, "height": im.height,
                "ocr_text": " ".join(text.split()), "status": "OK"}
    except Exception as e:
        return {**base, "file": "", "width": "", "height": "", "ocr_text": "",
                "status": f"ERROR: {type(e).__name__}: {e}"[:500]}

records = []
with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
    futures = [pool.submit(fetch, row) for row in df.itertuples(index=False)]
    for i, future in enumerate(concurrent.futures.as_completed(futures), 1):
        try:
            records.append(future.result())
        except Exception as exc:
            records.append({"message_id": "", "date": "", "media_index": "",
                            "url": "", "file": "", "width": "", "height": "",
                            "ocr_text": "", "status": f"WORKER_ERROR: {exc}"[:500]})
        if i % 10 == 0:
            print(f"OCR_PROGRESS {i}/{len(futures)}", flush=True)

out = pd.DataFrame(records)
if not out.empty:
    out = out.sort_values(["date", "message_id"], na_position="last")
out.to_csv("output/alpha_trade_zone/media_ocr.csv", index=False)
print("MEDIA_TOTAL", len(out), flush=True)
print("MEDIA_OK", int((out.status == "OK").sum()), flush=True)
print("OCR_NONEMPTY", int(out.ocr_text.fillna("").str.len().gt(0).sum()), flush=True)
print(out[["message_id","media_index","status","ocr_text"]].head(20).to_string(index=False), flush=True)
