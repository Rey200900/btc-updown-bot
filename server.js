import express from "express";
import crypto from "crypto";
import path from "path";

const app = express();
app.use(express.json());
app.use(express.static(path.join(process.cwd(), "public")));

const BOT_TOKEN = process.env.BOT_TOKEN || "";
const SCAN_INTERVAL_MS = Number(process.env.SCAN_INTERVAL_MS || 60000);
const ALERT_COOLDOWN_MS = Number(process.env.ALERT_COOLDOWN_MS || 12 * 60 * 1000);
let alertChatId = process.env.ALERT_CHAT_ID || process.env.TELEGRAM_CHAT_ID || "";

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

const headers = { "User-Agent": "Mozilla/5.0", Accept: "application/json" };
const cache = new Map();
const intelCache = new Map();

function intervalMs(tf) {
  if (tf === "5m") return 5 * 60e3;
  if (tf === "15m") return 15 * 60e3;
  if (tf === "1h") return 60 * 60e3;
  if (tf === "4h") return 4 * 60 * 60e3;
  return 24 * 60 * 60e3;
}

async function fetchJsonTimeout(url, ms = 4500) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(ms) });
  if (!res.ok) throw new Error(`upstream_${res.status}`);
  return res.json();
}

async function getKlinesWithFallback(market, interval, limit = 80) {
  const key = `klines:${market}:${interval}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < 2500) return hit.data;

  const step = intervalMs(interval);
  let klines = null;

  // 1) Binance
  try {
    const base = market === "spot" ? "https://api.binance.com/api/v3" : "https://fapi.binance.com/fapi/v1";
    const rows = await fetchJsonTimeout(`${base}/klines?symbol=BTCUSDT&interval=${interval}&limit=${limit}`);
    if (Array.isArray(rows) && rows.length) klines = rows;
  } catch {}

  // 2) OKX
  if (!klines) {
    try {
      const instId = market === "spot" ? "BTC-USDT" : "BTC-USDT-SWAP";
      const barMap = { "5m": "5m", "15m": "15m", "1h": "1H", "4h": "4H", "1d": "1D" };
      const j = await fetchJsonTimeout(
        `https://www.okx.com/api/v5/market/candles?instId=${instId}&bar=${barMap[interval] || "15m"}&limit=${limit}`
      );
      const rows = Array.isArray(j?.data) ? j.data.slice().reverse() : [];
      if (rows.length) {
        klines = rows.map(k => [
          Number(k[0]), String(k[1]), String(k[2]), String(k[3]), String(k[4]), String(k[5]), Number(k[0]) + step
        ]);
      }
    } catch {}
  }

  // 3) Bybit
  if (!klines) {
    const category = market === "spot" ? "spot" : "linear";
    const ivMap = { "5m": "5", "15m": "15", "1h": "60", "4h": "240", "1d": "D" };
    const j = await fetchJsonTimeout(
      `https://api.bybit.com/v5/market/kline?category=${category}&symbol=BTCUSDT&interval=${ivMap[interval] || "15"}&limit=${limit}`
    );
    const rows = Array.isArray(j?.result?.list) ? j.result.list.slice().reverse() : [];
    if (!rows.length) throw new Error("all_klines_failed");
    klines = rows.map(k => [
      Number(k[0]), String(k[1]), String(k[2]), String(k[3]), String(k[4]), String(k[5]), Number(k[0]) + step
    ]);
  }

  cache.set(key, { ts: Date.now(), data: klines });
  return klines;
}

function calcEMA(arr, period) {
  if (!arr.length) return [];
  const k = 2 / (period + 1);
  const out = [arr[0]];
  for (let i = 1; i < arr.length; i++) out.push(arr[i] * k + out[i - 1] * (1 - k));
  return out;
}

function calcRSI(closes, period = 14) {
  if (closes.length <= period) return 50;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff; else losses -= diff;
  }
  let avgG = gains / period, avgL = losses / period;
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    avgG = (avgG * (period - 1) + Math.max(diff, 0)) / period;
    avgL = (avgL * (period - 1) + Math.max(-diff, 0)) / period;
  }
  return avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
}

function calcATR(candles, period = 14) {
  if (candles.length < 2) return 0;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i], p = candles[i - 1];
    trs.push(Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c)));
  }
  const slice = trs.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / Math.max(1, slice.length);
}

async function computeIntel(symbol = "BTCUSDT", market = "PERP") {
  const cacheKey = `${market}:${symbol}`;
  const cached = intelCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < 8000) return cached.data;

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

  try {
    const base = market === "PERP" ? "https://fapi.binance.com" : "https://api.binance.com";
    const depthPath = market === "PERP" ? "/fapi/v1/depth" : "/api/v3/depth";
    const depth = await fetchJsonTimeout(`${base}${depthPath}?symbol=${symbol}&limit=50`, 4000);
    let fundingRate = 0;
    if (market === "PERP") {
      try {
        const prem = await fetchJsonTimeout(`${base}/fapi/v1/premiumIndex?symbol=${symbol}`, 4000);
        fundingRate = Number(prem?.lastFundingRate || 0);
      } catch {}
    }
    const data = { source: "binance-intel", symbol, market, ...computeBias(depth.bids, depth.asks, fundingRate), updatedAt: Date.now() };
    intelCache.set(cacheKey, { ts: Date.now(), data });
    return data;
  } catch (binanceErr) {
    try {
      const instId = market === "SPOT" ? "BTC-USDT" : "BTC-USDT-SWAP";
      const j = await fetchJsonTimeout(`https://www.okx.com/api/v5/market/books?instId=${instId}&sz=50`, 4500);
      const book = j?.data?.[0];
      if (!book) throw new Error("okx_empty");
      const data = { source: "okx-intel", symbol, market, ...computeBias(book.bids, book.asks, 0), fallbackFrom: binanceErr.message, updatedAt: Date.now() };
      intelCache.set(cacheKey, { ts: Date.now(), data });
      return data;
    } catch (okxErr) {
      try {
        const category = market === "SPOT" ? "spot" : "linear";
        const j = await fetchJsonTimeout(`https://api.bybit.com/v5/market/orderbook?category=${category}&symbol=BTCUSDT&limit=50`, 4500);
        const book = j?.result;
        if (!book) throw new Error("bybit_empty");
        const data = { source: "bybit-intel", symbol, market, ...computeBias(book.b, book.a, 0), fallbackFrom: okxErr.message, updatedAt: Date.now() };
        intelCache.set(cacheKey, { ts: Date.now(), data });
        return data;
      } catch (bybitErr) {
        return { source: "degraded", bias: "NEUTRAL", error: bybitErr.message, updatedAt: Date.now() };
      }
    }
  }
}

async function sendTelegramAlert(chatId, text) {
  if (!BOT_TOKEN || !chatId) return false;
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: String(text).slice(0, 1000) })
  });
  return r.ok;
}

const watcherState = {
  running: false,
  lastScanAt: 0,
  lastStatus: "init",
  lastAlertKey: "",
  lastAlertAt: 0,
  lastSetup: null
};

async function evaluateBackgroundSetup() {
  const [raw5, raw15, raw1h, intel] = await Promise.all([
    getKlinesWithFallback("perp", "5m", 60),
    getKlinesWithFallback("perp", "15m", 80),
    getKlinesWithFallback("perp", "1h", 60),
    computeIntel("BTCUSDT", "PERP")
  ]);

  const toCandles = rows => rows.map(k => ({
    t: Number(k[0]), o: Number(k[1]), h: Number(k[2]), l: Number(k[3]), c: Number(k[4]), v: Number(k[5]), ct: Number(k[6])
  }));
  const c5 = toCandles(raw5), c15 = toCandles(raw15), c1h = toCandles(raw1h);
  const trend = arr => {
    const cl = arr.map(x => x.c);
    return calcEMA(cl, 9).at(-1) >= calcEMA(cl, 21).at(-1) ? "UP" : "DOWN";
  };
  const t5 = trend(c5), t15 = trend(c15), t1h = trend(c1h);
  const upVotes = [t5, t15, t1h].filter(x => x === "UP").length;
  const align = Math.max(upVotes, 3 - upVotes);
  const dir = upVotes >= 2 ? "UP" : "DOWN";

  const last = c15.at(-1);
  const closes = c15.map(x => x.c);
  const rsi = calcRSI(closes, 14);
  const atr = calcATR(c15, 14);
  const atrPct = (atr / Math.max(1, last.c)) * 100;
  const avgVol = c15.slice(-20, -1).reduce((a, b) => a + b.v, 0) / Math.max(1, c15.slice(-20, -1).length);
  const rvol = last.v / Math.max(1e-9, avgVol);
  const remSec = Math.max(0, Math.round((last.ct - Date.now()) / 1000));

  const overextended = (dir === "UP" && rsi >= 80) || (dir === "DOWN" && rsi <= 20);
  const highVol = atrPct >= 0.55;
  const goodPosition = align >= 2 && rvol >= 0.65 && !highVol && !overextended && remSec >= 90;

  return {
    symbol: "BTC/USDT PERP",
    interval: "15m",
    price: last.c,
    dir,
    align,
    mtf: `${t5}/${t15}/${t1h}`,
    rsi: Number(rsi.toFixed(1)),
    rvol: Number(rvol.toFixed(2)),
    atrPct: Number(atrPct.toFixed(2)),
    remSec,
    intelSource: intel.source,
    intelBias: intel.bias,
    highVol,
    overextended,
    goodPosition,
    tp: Number((dir === "DOWN" ? last.c - atr * 1.1 : last.c + atr * 1.1).toFixed(1)),
    sl: Number((dir === "DOWN" ? last.c + atr * 1.2 : last.c - atr * 1.2).toFixed(1))
  };
}

async function runWatcherTick() {
  if (watcherState.running) return;
  watcherState.running = true;
  try {
    const setup = await evaluateBackgroundSetup();
    watcherState.lastScanAt = Date.now();
    watcherState.lastSetup = setup;
    watcherState.lastStatus = setup.goodPosition ? "SETUP_READY" : (setup.highVol ? "HIGH_VOL_WAIT" : "FILTERED_WAIT");

    if (setup.goodPosition && alertChatId) {
      const candleBucket = Math.floor(Date.now() / (15 * 60 * 1000));
      const key = `${setup.dir}:${candleBucket}`;
      const cooldownOk = Date.now() - watcherState.lastAlertAt >= ALERT_COOLDOWN_MS;
      if (key !== watcherState.lastAlertKey && cooldownOk) {
        const msg = [
          `🎯 Oportunidad ${setup.dir === "UP" ? "SUBIR" : "BAJAR"} · ${setup.symbol} (15m)`,
          `Precio: $${setup.price.toLocaleString("en-US")} · Restan ${setup.remSec}s`,
          `Confluencia: ${setup.align}/3 MTF (${setup.mtf}) · RSI ${setup.rsi} · RVOL ${setup.rvol}x`,
          `Obj: $${setup.tp.toLocaleString("en-US")} | Stop: $${setup.sl.toLocaleString("en-US")}`,
          `Intel: ${setup.intelSource} (${setup.intelBias})`
        ].join("\n");
        const sent = await sendTelegramAlert(alertChatId, msg);
        if (sent) {
          watcherState.lastAlertKey = key;
          watcherState.lastAlertAt = Date.now();
        }
      }
    }
  } catch (err) {
    watcherState.lastStatus = `error:${err?.message || "tick_fail"}`;
  } finally {
    watcherState.running = false;
  }
}

app.get("/health", (_req, res) => res.json({ ok: true, watcher: watcherState }));

app.get("/api/snapshot", async (req, res) => {
  try {
    const market = req.query.market === "spot" ? "spot" : "perp";
    const interval = ["5m", "15m", "1h", "4h", "1d"].includes(req.query.interval) ? req.query.interval : "15m";
    const klines = await getKlinesWithFallback(market, interval, 80);
    res.json({ market, interval, klines });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get("/api/intel", async (req, res) => {
  const symbol = String(req.query.symbol || "BTCUSDT").toUpperCase();
  const market = String(req.query.market || "PERP").toUpperCase() === "SPOT" ? "SPOT" : "PERP";
  const data = await computeIntel(symbol, market);
  res.status(data.source === "degraded" ? 502 : 200).json(data);
});

app.post("/api/register-alert", (req, res) => {
  const tgUser = verifyTelegramInitData(req.header("X-Telegram-Init-Data"));
  if (!tgUser?.id || !BOT_TOKEN) return res.status(401).json({ error: "No autorizado" });
  alertChatId = String(tgUser.id);
  res.json({ ok: true, registered: true });
});

app.post("/api/notify", async (req, res) => {
  const tgUser = verifyTelegramInitData(req.header("X-Telegram-Init-Data"));
  if (!tgUser?.id || !BOT_TOKEN) return res.status(401).json({ error: "No autorizado" });
  alertChatId = String(tgUser.id);
  const text = String(req.body?.text || "").slice(0, 500);
  const sent = await sendTelegramAlert(tgUser.id, text);
  if (!sent) return res.status(502).json({ error: "telegram_send_failed" });
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  runWatcherTick();
  setInterval(runWatcherTick, SCAN_INTERVAL_MS);
});
