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

  const headers = {
    "User-Agent": "Mozilla/5.0",
    Accept: "application/json"
  };

  const computeBias = (bids, asks, fundingRate = 0) => {
    const bidVol = (bids || []).reduce((acc, [, q]) => acc + Number(q || 0), 0);
    const askVol = (asks || []).reduce((acc, [, q]) => acc + Number(q || 0), 0);
    const totalVol = Math.max(1e-9, bidVol + askVol);
    const imbalance = (bidVol - askVol) / totalVol;

    let score = imbalance * 100;
    if (fundingRate > 0.0005) score -= 12;
    if (fundingRate < -0.0005) score += 12;

    const bias = score >= 8 ? "UP" : score <= -8 ? "DOWN" : "NEUTRAL";
    return { bias, imbalance: Number(imbalance.toFixed(3)), fundingRate };
  };

  // 1) Intento Binance (PERP o SPOT)
  try {
    const base =
      market === "PERP" ? "https://fapi.binance.com" : "https://api.binance.com";
    const depthPath = market === "PERP" ? "/fapi/v1/depth" : "/api/v3/depth";

    const requests = [
      fetch(`${base}${depthPath}?symbol=${symbol}&limit=50`, {
        headers,
        signal: AbortSignal.timeout(4000)
      })
    ];
    if (market === "PERP") {
      requests.push(
        fetch(`${base}/fapi/v1/premiumIndex?symbol=${symbol}`, {
          headers,
          signal: AbortSignal.timeout(4000)
        })
      );
    }

    const responses = await Promise.all(requests);
    if (!responses[0].ok) throw new Error(`binance_depth_${responses[0].status}`);
    const depth = await responses[0].json();

    let fundingRate = 0;
    if (market === "PERP" && responses[1]?.ok) {
      const prem = await responses[1].json();
      fundingRate = Number(prem.lastFundingRate || 0);
    }

    const calc = computeBias(depth.bids, depth.asks, fundingRate);
    const data = {
      source: "binance-intel",
      symbol,
      market,
      ...calc,
      updatedAt: Date.now()
    };
    intelCache.set(cacheKey, { ts: Date.now(), data });
    return res.json(data);
  } catch (binanceErr) {
    // 2) Respaldo externo: OKX orderbook
    try {
      const instId = market === "SPOT" ? "BTC-USDT" : "BTC-USDT-SWAP";
      const r = await fetch(
        `https://www.okx.com/api/v5/market/books?instId=${instId}&sz=50`,
        { headers, signal: AbortSignal.timeout(4500) }
      );
      if (!r.ok) throw new Error(`okx_${r.status}`);
      const j = await r.json();
      const book = j?.data?.[0];
      if (!book) throw new Error("okx_empty");

      const calc = computeBias(book.bids, book.asks, 0);
      const data = {
        source: "okx-intel",
        symbol,
        market,
        ...calc,
        fallbackFrom: binanceErr?.message || "depth_failed",
        updatedAt: Date.now()
      };
      intelCache.set(cacheKey, { ts: Date.now(), data });
      return res.json(data);
    } catch (okxErr) {
      // 3) Respaldo externo: Bybit orderbook
      try {
        const category = market === "SPOT" ? "spot" : "linear";
        const r = await fetch(
          `https://api.bybit.com/v5/market/orderbook?category=${category}&symbol=BTCUSDT&limit=50`,
          { headers, signal: AbortSignal.timeout(4500) }
        );
        if (!r.ok) throw new Error(`bybit_${r.status}`);
        const j = await r.json();
        const book = j?.result;
        if (!book) throw new Error("bybit_empty");

        const calc = computeBias(book.b, book.a, 0);
        const data = {
          source: "bybit-intel",
          symbol,
          market,
          ...calc,
          fallbackFrom: okxErr?.message || "okx_failed",
          updatedAt: Date.now()
        };
        intelCache.set(cacheKey, { ts: Date.now(), data });
        return res.json(data);
      } catch (bybitErr) {
        return res.status(200).json({
          source: "degraded",
          bias: "NEUTRAL",
          error: bybitErr?.message || "all_orderbooks_blocked",
          updatedAt: Date.now()
        });
      }
    }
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
