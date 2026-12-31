import express from "express";
import crypto from "crypto";
import path from "path";

const app = express();
app.use(express.json());
app.use(express.static(path.join(process.cwd(), "public")));

const BOT_TOKEN = process.env.BOT_TOKEN || "";

function verifyTelegramInitData(initData) {
  if (!BOT_TOKEN || !initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const checkString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const computed = crypto.createHmac("sha256", secret).update(checkString).digest("hex");
  if (computed !== hash) return null;
  const userRaw = params.get("user");
  return userRaw ? JSON.parse(userRaw) : null;
}

const cache = new Map();
async function cachedFetch(key, url, ttlMs) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < ttlMs) return hit.data;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Upstream ${res.status}`);
  const data = await res.json();
  cache.set(key, { ts: Date.now(), data });
  return data;
}

const intelCache = new Map();

app.get("/health", (_req, res) => res.json({ ok: true }));

app.get("/api/snapshot", async (req, res) => {
  try {
    const market = req.query.market === "spot" ? "spot" : "perp";
    const interval = ["5m", "15m", "1h", "4h", "1d"].includes(req.query.interval)
      ? req.query.interval
      : "15m";
    const base =
      market === "spot"
        ? "https://api.binance.com/api/v3"
        : "https://fapi.binance.com/fapi/v1";
    const klines = await cachedFetch(
      `${market}:${interval}`,
      `${base}/klines?symbol=BTCUSDT&interval=${interval}&limit=80`,
      1500
    );
    res.json({ market, interval, klines });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get("/api/intel", async (req, res) => {
  const symbol = String(req.query.symbol || "BTCUSDT").toUpperCase();
  const market =
    String(req.query.market || "PERP").toUpperCase() === "SPOT" ? "SPOT" : "PERP";
  const cacheKey = `${market}:${symbol}`;
  const cached = intelCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < 4000) return res.json(cached.data);

  try {
    const base =
      market === "PERP" ? "https://fapi.binance.com" : "https://api.binance.com";
    const depthPath = market === "PERP" ? "/fapi/v1/depth" : "/api/v3/depth";

    const requests = [
      fetch(`${base}${depthPath}?symbol=${symbol}&limit=50`, {
        signal: AbortSignal.timeout(4000)
      })
    ];
    if (market === "PERP") {
      requests.push(
        fetch(`${base}/fapi/v1/premiumIndex?symbol=${symbol}`, {
          signal: AbortSignal.timeout(4000)
        })
      );
    }

    const responses = await Promise.all(requests);
    if (!responses[0].ok) throw new Error("depth_failed");
    const depth = await responses[0].json();

    const bidVol = (depth.bids || []).reduce((acc, [, q]) => acc + Number(q || 0), 0);
    const askVol = (depth.asks || []).reduce((acc, [, q]) => acc + Number(q || 0), 0);
    const totalVol = Math.max(1e-9, bidVol + askVol);
    const imbalance = (bidVol - askVol) / totalVol;

    let fundingRate = 0;
    if (market === "PERP" && responses[1]?.ok) {
      const prem = await responses[1].json();
      fundingRate = Number(prem.lastFundingRate || 0);
    }

    let score = imbalance * 100;
    if (fundingRate > 0.0005) score -= 12;
    if (fundingRate < -0.0005) score += 12;

    const bias = score >= 8 ? "UP" : score <= -8 ? "DOWN" : "NEUTRAL";
    const data = {
      source: "binance-intel",
      symbol,
      market,
      bias,
      imbalance: Number(imbalance.toFixed(3)),
      fundingRate,
      updatedAt: Date.now()
    };
    intelCache.set(cacheKey, { ts: Date.now(), data });
    return res.json(data);
  } catch (err) {
    return res.status(502).json({
      source: "fallback",
      bias: "NEUTRAL",
      error: err?.message || "intel_unavailable"
    });
  }
});

app.post("/api/notify", async (req, res) => {
  const tgUser = verifyTelegramInitData(req.header("X-Telegram-Init-Data"));
  if (!tgUser?.id || !BOT_TOKEN) {
    return res.status(401).json({ error: "No autorizado" });
  }
  const text = String(req.body?.text || "").slice(0, 500);
  const tgRes = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: tgUser.id, text })
  });
  if (!tgRes.ok) {
    return res.status(502).json({ error: "telegram_send_failed" });
  }
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
