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

app.get("/health", (_req, res) => res.json({ ok: true }));

app.get("/api/snapshot", async (req, res) => {
  try {
    const market = req.query.market === "spot" ? "spot" : "perp";
    const interval = ["5m", "15m", "1h", "4h", "1d"].includes(req.query.interval)
      ? req.query.interval
      : "15m";
    const base = market === "spot" ? "https://api.binance.com/api/v3" : "https://fapi.binance.com/fapi/v1";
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

app.post("/api/notify", async (req, res) => {
  const tgUser = verifyTelegramInitData(req.header("X-Telegram-Init-Data"));
  if (!tgUser?.id || !BOT_TOKEN) return res.status(401).json({ error: "No autorizado" });
  const text = String(req.body?.text || "").slice(0, 500);
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: tgUser.id, text })
  });
  res.json({ ok: true });
});

app.listen(process.env.PORT || 3000);
