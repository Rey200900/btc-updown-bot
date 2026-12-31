import express from "express";
import crypto from "crypto";
import path from "path";

const app = express();
app.use(express.json());
app.use(express.static(path.join(process.cwd(), "public")));

const BOT_TOKEN = process.env.BOT_TOKEN || "";
const SCAN_INTERVAL_MS = Number(process.env.SCAN_INTERVAL_MS || 60000);
const ALERT_COOLDOWN_MS = Number(process.env.ALERT_COOLDOWN_MS || 15 * 60 * 1000);
const CALM_COOLDOWN_MS = Number(process.env.CALM_COOLDOWN_MS || 30 * 60 * 1000);
const STALE_INTEL_MAX_MS = 60 * 1000;
const STALE_KLINES_MAX_MS = 60 * 1000;
const WATCH_TFS = ["15m", "1h"];

let alertChatId = process.env.ALERT_CHAT_ID || process.env.TELEGRAM_CHAT_ID || "";

const TF_CONFIG = {
  "15m": {
    mtf: ["5m", "15m", "1h"],
    highVolAtrPct: 0.55,
    calmAtrPct: 0.42,
    compressionAtrPct: 0.22,
    flatSpreadPct: 0.14,
    cascadeMovePct: 1.8,
    minRvol: 0.70,
    minScore: 76,
    minRemSec: 180,
    minCooldownMs: ALERT_COOLDOWN_MS
  },
  "1h": {
    mtf: ["15m", "1h", "4h"],
    highVolAtrPct: 0.90,
    calmAtrPct: 0.68,
    compressionAtrPct: 0.35,
    flatSpreadPct: 0.24,
    cascadeMovePct: 2.8,
    minRvol: 0.75,
    minScore: 78,
    minRemSec: 420,
    minCooldownMs: Math.max(ALERT_COOLDOWN_MS, 30 * 60 * 1000)
  }
};

const headers = {
  "User-Agent": "Mozilla/5.0",
  Accept: "application/json"
};

const klinesCache = new Map();
const intelCache = new Map();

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
  const hit = klinesCache.get(key);
  if (hit && Date.now() - hit.ts < 3000) {
    return { klines: hit.data, source: hit.source, stale: false };
  }

  const step = intervalMs(interval);
  let klines = null;
  let source = "";

  try {
    const base =
      market === "spot"
        ? "https://api.binance.com/api/v3"
        : "https://fapi.binance.com/fapi/v1";
    const rows = await fetchJsonTimeout(
      `${base}/klines?symbol=BTCUSDT&interval=${interval}&limit=${limit}`,
      4000
    );
    if (Array.isArray(rows) && rows.length) {
      klines = rows;
      source = "binance";
    }
  } catch {}

  if (!klines) {
    try {
      const instId = market === "spot" ? "BTC-USDT" : "BTC-USDT-SWAP";
      const barMap = { "5m": "5m", "15m": "15m", "1h": "1H", "4h": "4H", "1d": "1D" };
      const j = await fetchJsonTimeout(
        `https://www.okx.com/api/v5/market/candles?instId=${instId}&bar=${barMap[interval] || "15m"}&limit=${limit}`,
        4500
      );
      const rows = Array.isArray(j?.data) ? j.data.slice().reverse() : [];
      if (rows.length) {
        klines = rows.map(k => [
          Number(k[0]),
          String(k[1]),
          String(k[2]),
          String(k[3]),
          String(k[4]),
          String(k[5]),
          Number(k[0]) + step
        ]);
        source = "okx";
      }
    } catch {}
  }

  if (!klines) {
    try {
      const category = market === "spot" ? "spot" : "linear";
      const ivMap = { "5m": "5", "15m": "15", "1h": "60", "4h": "240", "1d": "D" };
      const j = await fetchJsonTimeout(
        `https://api.bybit.com/v5/market/kline?category=${category}&symbol=BTCUSDT&interval=${ivMap[interval] || "15"}&limit=${limit}`,
        4500
      );
      const rows = Array.isArray(j?.result?.list) ? j.result.list.slice().reverse() : [];
      if (rows.length) {
        klines = rows.map(k => [
          Number(k[0]),
          String(k[1]),
          String(k[2]),
          String(k[3]),
          String(k[4]),
          String(k[5]),
          Number(k[0]) + step
        ]);
        source = "bybit";
      }
    } catch {}
  }

  if (klines) {
    klinesCache.set(key, { ts: Date.now(), data: klines, source });
    return { klines, source, stale: false };
  }

  if (hit && Date.now() - hit.ts < STALE_KLINES_MAX_MS) {
    return { klines: hit.data, source: `${hit.source}-cache`, stale: true };
  }

  throw new Error("all_klines_failed");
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
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  let avgG = gains / period;
  let avgL = losses / period;
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    avgG = (avgG * (period - 1) + Math.max(diff, 0)) / period;
    avgL = (avgL * (period - 1) + Math.max(-diff, 0)) / period;
  }
  return avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
}

function calcMACD(closes) {
  const e12 = calcEMA(closes, 12);
  const e26 = calcEMA(closes, 26);
  const line = closes.map((_, i) => e12[i] - e26[i]);
  const sig = calcEMA(line, 9);
  const hist = line.map((v, i) => v - sig[i]);
  return { line, sig, hist };
}

function calcATR(candles, period = 14) {
  if (candles.length < 2) return 0;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1];
    trs.push(Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c)));
  }
  const slice = trs.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / Math.max(1, slice.length);
}

function calcVWAP(candles, lookback = 30) {
  let pv = 0;
  let vol = 0;
  for (const c of candles.slice(-lookback)) {
    const tp = (c.h + c.l + c.c) / 3;
    pv += tp * c.v;
    vol += c.v;
  }
  return vol > 0 ? pv / vol : (candles.at(-1)?.c || 0);
}

async function computeIntel(symbol = "BTCUSDT", market = "PERP") {
  const cacheKey = `${market}:${symbol}`;
  const cached = intelCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < 10000) {
    return { ...cached.data, stale: false };
  }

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

  let lastErr = "intel_failed";

  try {
    const base =
      market === "PERP" ? "https://fapi.binance.com" : "https://api.binance.com";
    const depthPath = market === "PERP" ? "/fapi/v1/depth" : "/api/v3/depth";
    const depth = await fetchJsonTimeout(
      `${base}${depthPath}?symbol=${symbol}&limit=50`,
      4000
    );
    let fundingRate = 0;
    if (market === "PERP") {
      try {
        const prem = await fetchJsonTimeout(
          `${base}/fapi/v1/premiumIndex?symbol=${symbol}`,
          4000
        );
        fundingRate = Number(prem?.lastFundingRate || 0);
      } catch {}
    }
    const data = {
      source: "binance-intel",
      symbol,
      market,
      ...computeBias(depth.bids, depth.asks, fundingRate),
      stale: false,
      updatedAt: Date.now()
    };
    intelCache.set(cacheKey, { ts: Date.now(), data });
    return data;
  } catch (err) {
    lastErr = err?.message || "binance_intel_failed";
  }

  try {
    const instId = market === "SPOT" ? "BTC-USDT" : "BTC-USDT-SWAP";
    const j = await fetchJsonTimeout(
      `https://www.okx.com/api/v5/market/books?instId=${instId}&sz=50`,
      4500
    );
    const book = j?.data?.[0];
    if (!book) throw new Error("okx_empty");
    const data = {
      source: "okx-intel",
      symbol,
      market,
      ...computeBias(book.bids, book.asks, 0),
      fallbackFrom: lastErr,
      stale: false,
      updatedAt: Date.now()
    };
    intelCache.set(cacheKey, { ts: Date.now(), data });
    return data;
  } catch (err) {
    lastErr = err?.message || "okx_intel_failed";
  }

  try {
    const category = market === "SPOT" ? "spot" : "linear";
    const j = await fetchJsonTimeout(
      `https://api.bybit.com/v5/market/orderbook?category=${category}&symbol=${symbol}&limit=50`,
      4500
    );
    const book = j?.result;
    if (!book) throw new Error("bybit_empty");
    const data = {
      source: "bybit-intel",
      symbol,
      market,
      ...computeBias(book.b, book.a, 0),
      fallbackFrom: lastErr,
      stale: false,
      updatedAt: Date.now()
    };
    intelCache.set(cacheKey, { ts: Date.now(), data });
    return data;
  } catch (err) {
    lastErr = err?.message || "bybit_intel_failed";
  }

  if (cached && Date.now() - cached.ts < STALE_INTEL_MAX_MS) {
    return {
      ...cached.data,
      stale: true,
      ageSec: Math.round((Date.now() - cached.ts) / 1000)
    };
  }

  return {
    source: "degraded",
    symbol,
    market,
    bias: "NEUTRAL",
    imbalance: 0,
    fundingRate: 0,
    stale: true,
    error: lastErr,
    updatedAt: Date.now()
  };
}

async function sendTelegramAlert(chatId, text) {
  if (!BOT_TOKEN || !chatId) return false;
  try {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: String(text).slice(0, 1200) }),
      signal: AbortSignal.timeout(5000)
    });
    if (!r.ok) {
      console.warn(`Telegram send failed: ${r.status}`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(`Telegram send error: ${err?.message || err}`);
    return false;
  }
}

function toCandles(rows) {
  return rows.map(k => ({
    t: Number(k[0]),
    o: Number(k[1]),
    h: Number(k[2]),
    l: Number(k[3]),
    c: Number(k[4]),
    v: Number(k[5]),
    ct: Number(k[6])
  }));
}

function trendOf(candles) {
  const closes = candles.map(x => x.c);
  const e9 = calcEMA(closes, 9).at(-1);
  const e21 = calcEMA(closes, 21).at(-1);
  return e9 >= e21 ? "UP" : "DOWN";
}

async function evaluateTimeframeSetup(tf, intel, klineMap) {
  const cfg = TF_CONFIG[tf];
  const [lowTf, midTf, highTf] = cfg.mtf;
  const candles = klineMap[midTf];
  const cLow = klineMap[lowTf];
  const cHigh = klineMap[highTf];

  if (!candles || candles.length < 30 || !cLow?.length || !cHigh?.length) {
    throw new Error(`insufficient_candles_${tf}`);
  }

  const now = Date.now();
  const step = intervalMs(tf);
  const last = candles.at(-1);
  const prev = candles.at(-2);
  const closes = candles.map(x => x.c);

  const tLow = trendOf(cLow);
  const tMid = trendOf(candles);
  const tHigh = trendOf(cHigh);
  const upVotes = [tLow, tMid, tHigh].filter(x => x === "UP").length;
  const align = Math.max(upVotes, 3 - upVotes);
  const dir = upVotes >= 2 ? "UP" : "DOWN";
  const lowTfOpposes = tLow !== dir;

  const ema9 = calcEMA(closes, 9).at(-1);
  const ema21 = calcEMA(closes, 21).at(-1);
  const ema50 = calcEMA(closes, 50).at(-1);
  const emaStackedUp = ema9 > ema21 && ema21 > ema50;
  const emaStackedDown = ema9 < ema21 && ema21 < ema50;
  const emaStacked = dir === "UP" ? emaStackedUp : emaStackedDown;
  const spreadPct = (Math.abs(ema9 - ema21) / Math.max(1, last.c)) * 100;

  const rsi = calcRSI(closes, 14);
  const macdHist = calcMACD(closes).hist.at(-1);
  const macdAgrees = (dir === "UP" && macdHist > 0) || (dir === "DOWN" && macdHist < 0);

  const atr = calcATR(candles, 14);
  const atrPct = (atr / Math.max(1, last.c)) * 100;
  const vwap = calcVWAP(candles, 30);
  const vwapAligned = (dir === "UP" && last.c >= vwap) || (dir === "DOWN" && last.c <= vwap);

  const avgVolSlice = candles.slice(-21, -1);
  const avgVol =
    avgVolSlice.reduce((a, b) => a + b.v, 0) / Math.max(1, avgVolSlice.length);
  const elapsedFrac = Math.min(1, Math.max(0.2, (now - last.t) / step));
  const rawRvol = last.v / Math.max(1e-9, avgVol);
  const prevRvol = prev.v / Math.max(1e-9, avgVol);
  const rvol = elapsedFrac < 0.25 ? prevRvol : Math.min(5, rawRvol / elapsedFrac);

  const last6 = candles.slice(-7, -1);
  const movePct6 = ((last.c - last6[0].o) / Math.max(1e-9, last6[0].o)) * 100;
  const prevBodyPct = (Math.abs(prev.c - prev.o) / Math.max(1e-9, prev.o)) * 100;

  const intelAvailable = intel.source !== "degraded";
  const intelAgrees = intelAvailable && intel.bias === dir;
  const intelContradicts =
    intelAvailable &&
    ((dir === "UP" && intel.bias === "DOWN") ||
      (dir === "DOWN" && intel.bias === "UP"));

  const remSec = Math.max(0, Math.round((last.ct - now) / 1000));
  const highVol = atrPct >= cfg.highVolAtrPct;
  const overextended = (dir === "UP" && rsi >= 76) || (dir === "DOWN" && rsi <= 24);
  const sharpImpulse =
    Math.abs(movePct6) >= cfg.cascadeMovePct ||
    prevBodyPct >= cfg.highVolAtrPct * 1.6;

  let regime = "TRANSICION";
  if (highVol || (sharpImpulse && overextended) || (overextended && rvol >= 1.8)) {
    regime = "CASCADA_TRAMPA";
  } else if (atrPct <= cfg.compressionAtrPct && spreadPct <= cfg.flatSpreadPct) {
    regime = "COMPRESION";
  } else if (
    !overextended &&
    emaStacked &&
    align >= 2 &&
    !lowTfOpposes &&
    rvol >= cfg.minRvol &&
    !intelContradicts
  ) {
    regime = "TENDENCIA_LIMPIA";
  }

  let score = 26 + align * 11;
  if (emaStacked) score += 10;
  if (vwapAligned) score += 8;
  if (intelAgrees) score += 12;
  else if (intelContradicts) score -= 14;
  if (!lowTfOpposes) score += 6;
  else score -= 10;
  if (rvol >= 0.9) score += 8;
  else if (rvol >= cfg.minRvol) score += 3;
  else score -= 10;
  if (macdAgrees) score += 7;
  else score -= 6;
  if (highVol) score -= 12;
  if (overextended) score -= 12;
  score = Math.max(0, Math.min(96, Math.round(score)));

  const reasons = [];
  if (regime === "CASCADA_TRAMPA") reasons.push(`régimen cascada/trampa (ATR ${atrPct.toFixed(2)}%)`);
  if (regime === "COMPRESION") reasons.push("compresión de rango");
  if (lowTfOpposes) reasons.push(`${lowTf} en contra (${tLow})`);
  if (overextended) reasons.push(`RSI extremo (${rsi.toFixed(1)})`);
  if (rvol < cfg.minRvol) reasons.push(`RVOL bajo (${rvol.toFixed(2)}x < ${cfg.minRvol.toFixed(2)}x)`);
  if (intelContradicts) reasons.push(`orderbook en contra (${intel.bias})`);
  if (remSec < cfg.minRemSec) reasons.push(`poco tiempo (${remSec}s)`);
  if (score < cfg.minScore) reasons.push(`confluencia insuficiente (${score}/100)`);

  const goodPosition =
    regime === "TENDENCIA_LIMPIA" &&
    align >= 2 &&
    !lowTfOpposes &&
    !intelContradicts &&
    score >= cfg.minScore &&
    rvol >= cfg.minRvol &&
    !highVol &&
    !overextended &&
    remSec >= cfg.minRemSec;

  return {
    symbol: "BTC/USDT PERP",
    interval: tf,
    candleOpenAt: last.t,
    price: Number(last.c.toFixed(1)),
    dir,
    regime,
    score,
    align,
    lowTfOpposes,
    mtfLabel: `${lowTf}:${tLow}/${midTf}:${tMid}/${highTf}:${tHigh}`,
    emaStacked,
    vwapAligned,
    rsi: Number(rsi.toFixed(1)),
    macdHist: Number(macdHist.toFixed(1)),
    rvol: Number(rvol.toFixed(2)),
    rawRvol: Number(rawRvol.toFixed(2)),
    atrPct: Number(atrPct.toFixed(2)),
    movePct6: Number(movePct6.toFixed(2)),
    remSec,
    intelSource: intel.source,
    intelBias: intel.bias,
    intelStale: Boolean(intel.stale),
    highVol,
    overextended,
    goodPosition,
    reasons,
    tp: Number((dir === "DOWN" ? last.c - atr * 1.1 : last.c + atr * 1.1).toFixed(1)),
    sl: Number((dir === "DOWN" ? last.c + atr * 1.2 : last.c - atr * 1.2).toFixed(1))
  };
}

function formatRegimeLabel(regime) {
  if (regime === "TENDENCIA_LIMPIA") return "Tendencia limpia";
  if (regime === "COMPRESION") return "Compresión";
  if (regime === "CASCADA_TRAMPA") return "Cascada / Trampa";
  return "Transición";
}

function formatSetupAlert(setup, { cameFromCascade = false, peakAtr = 0 } = {}) {
  const dirWord = setup.dir === "UP" ? "SUBIR" : "BAJAR";
  const header = cameFromCascade
    ? `🟢 Fin de cascada + Entrada ${dirWord} · BTC/USDT (${setup.interval})`
    : `🎯 Oportunidad ${dirWord} · BTC/USDT (${setup.interval})`;
  const lines = [
    header,
    `Régimen: ${formatRegimeLabel(setup.regime)} · Confluencia ${setup.score}/100`,
    `Precio: $${setup.price.toLocaleString("en-US")} · Restan ${setup.remSec}s`,
    `MTF (${setup.align}/3): ${setup.mtfLabel}`,
    `RSI ${setup.rsi} · RVOL ${setup.rvol}x · ATR ${setup.atrPct}%`,
    `Obj: $${setup.tp.toLocaleString("en-US")} | Stop: $${setup.sl.toLocaleString("en-US")}`,
    `Intel: ${setup.intelSource} (${setup.intelBias})`
  ];
  if (cameFromCascade && peakAtr > 0) {
    lines.splice(2, 0, `Volatilidad bajó: ATR ${peakAtr}% → ${setup.atrPct}%`);
  }
  return lines.join("\n");
}

function formatCalmAlert(setup, peakAtr) {
  return [
    `🟢 Fin de cascada / Régimen listo · BTC/USDT (${setup.interval})`,
    `ATR bajó de ${peakAtr}% → ${setup.atrPct}% (2 ciclos estable)`,
    `Régimen actual: ${formatRegimeLabel(setup.regime)} · Sesgo ${setup.dir === "UP" ? "SUBIR" : "BAJAR"}`,
    `Precio: $${setup.price.toLocaleString("en-US")} · RSI ${setup.rsi} · RVOL ${setup.rvol}x`,
    `MTF (${setup.align}/3): ${setup.mtfLabel}`,
    `Intel: ${setup.intelSource} (${setup.intelBias})`,
    `Aún sin gatillo perfecto (${setup.reasons.slice(0, 2).join(", ") || "esperando confirmación"}), pero ya vale la pena mirar.`
  ].join("\n");
}

function makeTfMemory() {
  return {
    lastStatus: "init",
    lastSetup: null,
    inCascade: false,
    cascadeSeenAt: 0,
    cascadePeakAtr: 0,
    calmStreak: 0,
    lastAlertKey: "",
    lastAlertAt: 0,
    lastCalmAlertAt: 0
  };
}

function resetCascade(tfMem) {
  tfMem.inCascade = false;
  tfMem.cascadeSeenAt = 0;
  tfMem.cascadePeakAtr = 0;
  tfMem.calmStreak = 0;
}

const watcherState = {
  running: false,
  lastScanAt: 0,
  lastSource: "",
  alertsSent: 0,
  timeframes: {
    "15m": makeTfMemory(),
    "1h": makeTfMemory()
  }
};

async function runWatcherTick() {
  if (watcherState.running) return;
  watcherState.running = true;
  try {
    const [r5, r15, r1h, r4h, intel] = await Promise.all([
      getKlinesWithFallback("perp", "5m", 60),
      getKlinesWithFallback("perp", "15m", 80),
      getKlinesWithFallback("perp", "1h", 80),
      getKlinesWithFallback("perp", "4h", 60),
      computeIntel("BTCUSDT", "PERP")
    ]);

    watcherState.lastScanAt = Date.now();
    watcherState.lastSource = `${r15.source} / ${intel.source}`;

    const klineMap = {
      "5m": toCandles(r5.klines),
      "15m": toCandles(r15.klines),
      "1h": toCandles(r1h.klines),
      "4h": toCandles(r4h.klines)
    };

    const now = Date.now();

    for (const tf of WATCH_TFS) {
      const tfMem = watcherState.timeframes[tf];
      const cfg = TF_CONFIG[tf];
      try {
        const setup = await evaluateTimeframeSetup(tf, intel, klineMap);
        tfMem.lastSetup = setup;
        tfMem.lastStatus = setup.goodPosition
          ? "SETUP_READY"
          : setup.regime === "CASCADA_TRAMPA"
          ? "CASCADE_WAIT"
          : setup.regime;

        if (setup.regime === "CASCADA_TRAMPA") {
          tfMem.inCascade = true;
          tfMem.cascadeSeenAt = tfMem.cascadeSeenAt || now;
          tfMem.cascadePeakAtr = Math.max(tfMem.cascadePeakAtr || 0, setup.atrPct);
          tfMem.calmStreak = 0;
        } else if (tfMem.inCascade) {
          const isCalmNow = setup.atrPct <= cfg.calmAtrPct && !setup.overextended;
          tfMem.calmStreak = isCalmNow ? tfMem.calmStreak + 1 : 0;
        }

        const candleBucket = Math.floor(setup.candleOpenAt / intervalMs(tf));
        const alertKey = `${tf}:${setup.dir}:${candleBucket}`;
        const setupCooldownOk = now - tfMem.lastAlertAt >= cfg.minCooldownMs;
        const calmCooldownOk = now - tfMem.lastCalmAlertAt >= CALM_COOLDOWN_MS;

        if (tfMem.inCascade && tfMem.calmStreak >= 2) {
          const peakAtr = Number((tfMem.cascadePeakAtr || setup.atrPct).toFixed(2));
          if (setup.goodPosition && alertChatId && alertKey !== tfMem.lastAlertKey && setupCooldownOk) {
            const sent = await sendTelegramAlert(
              alertChatId,
              formatSetupAlert(setup, { cameFromCascade: true, peakAtr })
            );
            if (sent) {
              tfMem.lastAlertKey = alertKey;
              tfMem.lastAlertAt = now;
              tfMem.lastCalmAlertAt = now;
              watcherState.alertsSent += 1;
              resetCascade(tfMem);
            }
          } else if (alertChatId && calmCooldownOk) {
            const sent = await sendTelegramAlert(alertChatId, formatCalmAlert(setup, peakAtr));
            if (sent) {
              tfMem.lastCalmAlertAt = now;
              watcherState.alertsSent += 1;
              resetCascade(tfMem);
            }
          } else if (!alertChatId || !calmCooldownOk) {
            resetCascade(tfMem);
          }
        } else if (setup.goodPosition && alertChatId && alertKey !== tfMem.lastAlertKey && setupCooldownOk) {
          const sent = await sendTelegramAlert(
            alertChatId,
            formatSetupAlert(setup, { cameFromCascade: false })
          );
          if (sent) {
            tfMem.lastAlertKey = alertKey;
            tfMem.lastAlertAt = now;
            watcherState.alertsSent += 1;
          }
        }
      } catch (tfErr) {
        tfMem.lastStatus = `error:${tfErr?.message || "tf_eval_failed"}`;
      }
    }
  } catch (err) {
    watcherState.lastSource = `error:${err?.message || "tick_fail"}`;
  } finally {
    watcherState.running = false;
  }
}

app.get("/health", (_req, res) =>
  res.json({
    ok: true,
    alertsConfigured: Boolean(BOT_TOKEN && alertChatId),
    watcher: watcherState
  })
);

app.get("/api/watcher", (_req, res) =>
  res.json({
    ok: true,
    alertsConfigured: Boolean(BOT_TOKEN && alertChatId),
    scanIntervalMs: SCAN_INTERVAL_MS,
    watcher: watcherState
  })
);

app.get("/api/snapshot", async (req, res) => {
  try {
    const market = req.query.market === "spot" ? "spot" : "perp";
    const interval = ["5m", "15m", "1h", "4h", "1d"].includes(req.query.interval)
      ? req.query.interval
      : "15m";
    const result = await getKlinesWithFallback(market, interval, 80);
    res.json({ market, interval, ...result });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get("/api/intel", async (req, res) => {
  const symbol = String(req.query.symbol || "BTCUSDT").toUpperCase();
  const market =
    String(req.query.market || "PERP").toUpperCase() === "SPOT" ? "SPOT" : "PERP";
  const data = await computeIntel(symbol, market);
  res.status(200).json(data);
});

app.post("/api/register-alert", (req, res) => {
  const tgUser = verifyTelegramInitData(req.header("X-Telegram-Init-Data"));
  if (!tgUser?.id || !BOT_TOKEN) {
    return res.status(401).json({ error: "No autorizado" });
  }
  alertChatId = String(tgUser.id);
  res.json({ ok: true, registered: true });
});

app.post("/api/test-alert", async (req, res) => {
  const tgUser = verifyTelegramInitData(req.header("X-Telegram-Init-Data"));
  if (!tgUser?.id || !BOT_TOKEN) {
    return res.status(401).json({ error: "No autorizado" });
  }
  alertChatId = String(tgUser.id);
  const s15 = watcherState.timeframes["15m"].lastSetup;
  const s1h = watcherState.timeframes["1h"].lastSetup;
  const msg = [
    "✅ Vigía conectado · BTC Up/Down AI Pro",
    s15
      ? `15m: ${formatRegimeLabel(s15.regime)} | ATR ${s15.atrPct}% | RSI ${s15.rsi}`
      : "15m: esperando primer escaneo",
    s1h
      ? `1h: ${formatRegimeLabel(s1h.regime)} | ATR ${s1h.atrPct}% | RSI ${s1h.rsi}`
      : "1h: esperando primer escaneo"
  ].join("\n");
  const sent = await sendTelegramAlert(tgUser.id, msg);
  if (!sent) return res.status(502).json({ error: "telegram_send_failed" });
  res.json({ ok: true });
});

app.post("/api/notify", async (req, res) => {
  const tgUser = verifyTelegramInitData(req.header("X-Telegram-Init-Data"));
  if (!tgUser?.id || !BOT_TOKEN) {
    return res.status(401).json({ error: "No autorizado" });
  }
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
