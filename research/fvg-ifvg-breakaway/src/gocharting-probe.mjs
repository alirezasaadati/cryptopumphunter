import fs from "node:fs/promises";

const queries = ["EVAA", "TAG", "PARTI"];
const results = [];

for (const q of queries) {
  const url = new URL("https://gocharting.com/sdk/instruments/search");
  url.searchParams.set("q", q);
  try {
    const response = await fetch(url, {
      headers: {
        accept: "application/json",
        "user-agent": "Mozilla/5.0 (compatible; ResearchBot/1.0)"
      }
    });
    const body = await response.text();
    let payload;
    try { payload = JSON.parse(body); } catch { payload = { raw: body.slice(0, 1200) }; }
    results.push({ query: q, httpStatus: response.status, payload });
  } catch (error) {
    results.push({ query: q, error: error.message });
  }
}

const report = {
  generatedAt: new Date().toISOString(),
  source: "GoCharting public instrument search endpoint",
  note: "Discovery probe only. This does not establish historical candle access or prove a specific exchange/market segment.",
  results
};

await fs.mkdir(new URL("../reports/", import.meta.url), { recursive: true });
const out = new URL("../reports/gocharting-symbol-probe.json", import.meta.url);
await fs.writeFile(out, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
