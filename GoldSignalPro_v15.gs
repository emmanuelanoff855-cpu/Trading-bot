/****************************************************
 GOLD SIGNAL PRO - v15
 Google Apps Script | Twelve Data | Telegram

 Logic:
   H4 trend and H1 trend must agree (EMA 9 / EMA 21)
   H1 RSI must confirm (not overbought / oversold)
   Quality score out of 10 (MIN_QUALITY needed), H4 + H1 only
   NEW: stop loss from market structure, targets at 1R / 2R / 3R, room-to-target check
   NEW: price guard (no buying a falling market / selling a rising one)
   NEW: cooldown (no repeat signal in the same direction for a few hours)
   NEW: signals only in set hours (Mon-Fri), and never from old/stale market data
   At most one signal per closed H1 candle.

 Script Properties needed:
   TELEGRAM_BOT_TOKEN
   TELEGRAM_CHAT_ID
   TWELVE_DATA_API_KEY

 After pasting: run testGetCandles, then testGoldSignalEngine,
 then previewSignalFormat. The 1-minute trigger stays as it is.
****************************************************/

// ====== CONFIG: change these to adjust the bot ======
const CONFIG = {
  SYMBOL: "XAU/USD",         // e.g. "EUR/USD"
  DECIMALS: 2,               // XAU/USD = 2, EUR/USD = 5, USD/JPY = 3
  SEND_WAIT_UPDATES: true,   // false = only send real BUY/SELL signals
  // (WAIT updates are sent once per hour, right after the hourly candle closes)

  // --- Signal rules ---
  MAX_H1_RSI_BUY: 70,        // no BUY if H1 RSI is above this
  MIN_H1_RSI_SELL: 30,       // no SELL if H1 RSI is below this

  // --- Signal quality: score out of 10. Only setups at or above MIN_QUALITY are sent ---
  MIN_QUALITY: 8,            // 8 = high quality only, 7 = balanced, 6 = more signals, 0 = off
  ADX_MIN: 20,               // H1 trend strength needed for the ADX point
  MAX_EXTENSION_ATR: 1.5,    // price must be within this many H1 ATRs of the H1 EMA 21
  SESSION_START_UTC: 12,     // peak-hours point: London + New York overlap starts (GMT)
  SESSION_END_UTC: 17,       // peak-hours point: overlap ends (GMT)

  // --- When signals are allowed (GMT = Ghana time) ---
  SIGNAL_START_UTC: 7,       // no signals before this hour (Mon-Fri)
  SIGNAL_END_UTC: 20,        // no signals from this hour on
  FRIDAY_END_UTC: 18,        // on Fridays signals stop earlier (weekend gap risk)
  STALE_DATA_MAX_HOURS: 2,   // newest closed candle older than this = market closed or holiday, no signal

  // --- Protection against bad signals ---
  PRICE_GUARD: true,         // BUY only if price is above H1 EMA 21 and EMA 9 is rising (SELL: the opposite)
  COOLDOWN_HOURS: 3,         // no new signal in the same direction for this long (restarts after a stop loss)

  // --- Entry ---
  ENTRY_MODE: "NOW",         // "NOW" = enter at market inside a zone, "LIMIT" = pending order
  NOW_CHASE: 3,              // NOW mode: how far price may run before the signal is too late
  NOW_VALID_MIN: 15,         // NOW mode: minutes the signal stays valid
  DISPLAY_TZ: "Africa/Accra",// time zone shown in messages (Ghana = GMT, no daylight saving)
  DISPLAY_TZ_LABEL: "Ghana time",
  ENTRY_OFFSET: 3,           // LIMIT mode: how far from current price (in price units, $3 on gold)
  ENTRY_ZONE_WIDTH: 1.0,     // LIMIT: width of the zone. NOW: how far on the better side of the price it starts
  ENTRY_VALID_HOURS: 1,      // how long the pending order stays valid (shown in the message)

  // --- Stop loss and targets ---
  LEVEL_MODE: "STRUCTURE",   // "STRUCTURE" = stop behind a real swing, "FIXED" = set distances, "ATR" = volatility based
  SWING_LOOKBACK: 40,        // STRUCTURE: how many H1 candles are scanned for swing highs and lows
  SL_ATR_BUFFER: 0.3,        // STRUCTURE: the stop sits this many ATRs beyond the swing
  MIN_RISK_ATR: 0.8,         // STRUCTURE: the stop is never closer than this many ATRs
  MAX_RISK: 20,              // STRUCTURE: no signal if the stop would be wider than this (price units)
  R_TARGETS: [1, 2, 3],      // STRUCTURE: TP1, TP2, TP3 as multiples of the risk (1R, 2R, 3R)
  SL_DISTANCE: 15,           // FIXED: stop loss distance from entry
  TP_DISTANCES: [20, 30, 45],// FIXED: TP1, TP2, TP3 distances from entry
  ATR_SL_MULT: 1.5,          // ATR mode: stop = 1.5 x H1 ATR
  RR_TARGETS: [1, 1.5, 2]    // ATR mode: TP1, TP2, TP3 as multiples of risk
};

// Twelve Data intervals used by the bot (all supported)
const SUPPORTED_INTERVALS = ["1min", "5min", "15min", "30min", "45min", "1h", "2h", "4h", "1day", "1week", "1month"];

// ====== 1. PROPERTIES ======
function getProp(name) {
  return PropertiesService.getScriptProperties().getProperty(name);
}

// ====== 2. TELEGRAM ======
// TELEGRAM_CHAT_ID can hold ONE id or SEVERAL separated by commas, for example:
//   123456789,-1001234567890     (your own chat + your channel)
function sendTelegramMessage(message, html) {
  const token = getProp("TELEGRAM_BOT_TOKEN");
  const rawIds = getProp("TELEGRAM_CHAT_ID");
  if (!token || !rawIds) {
    throw new Error("Missing Telegram credentials. Check Script Properties.");
  }
  if (!message || String(message).trim() === "") {
    throw new Error("Telegram message is empty.");
  }

  const ids = String(rawIds).split(",")
    .map(function (x) { return x.trim(); })
    .filter(Boolean);

  let sent = 0;
  const errors = [];
  ids.forEach(function (chatId) {
    try {
      sendTelegramTo(token, chatId, message, html);
      sent++;
    } catch (e) {
      errors.push(chatId + " -> " + e.message);
    }
  });

  if (errors.length) Logger.log("Telegram problems: " + errors.join(" | "));
  if (sent === 0) {
    throw new Error("Telegram send failed for every chat: " + errors.join(" | "));
  }
  return sent;
}

function sendTelegramTo(token, chatId, message, html) {
  const payload = { chat_id: chatId, text: message, disable_web_page_preview: true };
  if (html) payload.parse_mode = "HTML";

  const response = UrlFetchApp.fetch(
    "https://api.telegram.org/bot" + token + "/sendMessage",
    {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    }
  );

  let result;
  try {
    result = JSON.parse(response.getContentText());
  } catch (e) {
    throw new Error("unreadable response: " + response.getContentText());
  }
  if (!result.ok) {
    // If Telegram rejects the formatting, resend as plain text so a signal is never lost
    if (html && /parse|entit/i.test(result.description || "")) {
      return sendTelegramTo(token, chatId, message.replace(/<[^>]+>/g, ""), false);
    }
    throw new Error("Telegram error (" + response.getResponseCode() + "): " +
      (result.description || response.getContentText()));
  }
  return result;
}

function testTelegramConnection() {
  sendTelegramMessage("GOLD SIGNAL PRO\n\nTelegram connection successful.");
  Logger.log("Telegram test message sent.");
}

// Run this AFTER making the bot an ADMIN of your channel and posting a message there.
// It lists every chat the bot has seen, with its ID (channel IDs start with -100).
function getTelegramChatId() {
  const token = getProp("TELEGRAM_BOT_TOKEN");
  if (!token) throw new Error("Missing Telegram bot token.");
  const response = UrlFetchApp.fetch(
    "https://api.telegram.org/bot" + token + "/getUpdates",
    { muteHttpExceptions: true }
  );
  const data = JSON.parse(response.getContentText());
  if (!data.ok) {
    Logger.log("Telegram error: " + response.getContentText());
    return;
  }
  const seen = {};
  (data.result || []).forEach(function (u) {
    const m = u.message || u.channel_post || u.edited_channel_post ||
              u.my_chat_member || u.edited_message;
    const chat = m && m.chat;
    if (chat && !seen[chat.id]) {
      seen[chat.id] = true;
      Logger.log("Chat: " + (chat.title || chat.username || chat.first_name || "?") +
                 " | type: " + chat.type + " | ID: " + chat.id);
    }
  });
  if (Object.keys(seen).length === 0) {
    Logger.log("No chats found yet. Make the bot an admin of the channel, " +
               "post a message in the channel, then run this again.");
  }
}

// ====== 3. TWELVE DATA ======
// Returns CLOSED candles only, oldest first, as numbers (cached to save credits).
function getCandles(interval, cacheMinutes) {
  interval = interval || "1h";                        // running it by hand from the editor works too
  if (cacheMinutes === undefined) cacheMinutes = 0;
  if (SUPPORTED_INTERVALS.indexOf(interval) === -1) {
    throw new Error("Unsupported interval '" + interval + "'. Use one of: " + SUPPORTED_INTERVALS.join(", "));
  }

  const cache = CacheService.getScriptCache();
  const key = "C_" + CONFIG.SYMBOL.replace("/", "") + "_" + interval;

  if (cacheMinutes !== 0) {
    const hit = cache.get(key);
    if (hit) return JSON.parse(hit);
  }

  const apiKey = getProp("TWELVE_DATA_API_KEY");
  if (!apiKey) throw new Error("Missing Twelve Data API key.");

  const url = "https://api.twelvedata.com/time_series" +
    "?symbol=" + encodeURIComponent(CONFIG.SYMBOL) +
    "&interval=" + encodeURIComponent(interval) +
    "&outputsize=100&timezone=UTC&apikey=" + encodeURIComponent(apiKey);

  countApiCall();
  const response = UrlFetchApp.fetch(url, { method: "get", muteHttpExceptions: true });
  const data = JSON.parse(response.getContentText());

  if (!data.values || !Array.isArray(data.values)) {
    throw new Error("Twelve Data error (" + interval + "): " +
      (data.message || "No candle data received."));
  }

  const candles = data.values
    .map(function (v) {
      return {
        datetime: v.datetime,
        open: Number(v.open),
        high: Number(v.high),
        low: Number(v.low),
        close: Number(v.close)
      };
    })
    .sort(function (a, b) {
      return a.datetime < b.datetime ? -1 : a.datetime > b.datetime ? 1 : 0;
    });

  const closed = candles.slice(0, -1); // last candle is still forming
  if (closed.length < 30) {
    throw new Error("Not enough candle history for " + interval + ".");
  }

  // cacheMinutes > 0: keep for that many minutes.
  // cacheMinutes < 0: keep until the next hourly close (used for H1), so the
  // bot reads fresh data right after every hour and does not waste API credits.
  let ttlSec = 0;
  if (cacheMinutes > 0) {
    ttlSec = cacheMinutes * 60;
  } else if (cacheMinutes < 0) {
    const now = new Date();
    const hourStart = Utilities.formatDate(now, "UTC", "yyyy-MM-dd HH:00:00");
    const fresh = candles[candles.length - 1].datetime === hourStart;
    const minutesIn = now.getUTCMinutes();
    if (fresh) {
      ttlSec = 3600 - (minutesIn * 60 + now.getUTCSeconds());
    } else {
      // The new hourly candle is not published yet: try again soon
      ttlSec = minutesIn < 10 ? 60 : 600;
    }
  }
  if (ttlSec > 0) {
    cache.put(key, JSON.stringify(closed), Math.max(1, Math.min(ttlSec, 21600)));
  }
  return closed;
}

// Live price, fetched only when a signal fires (1 extra credit per signal).
function getLivePrice(fallback) {
  try {
    const apiKey = getProp("TWELVE_DATA_API_KEY");
    const url = "https://api.twelvedata.com/price?symbol=" +
      encodeURIComponent(CONFIG.SYMBOL) + "&apikey=" + encodeURIComponent(apiKey);
    countApiCall();
    const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    const data = JSON.parse(res.getContentText());
    const p = Number(data.price);
    if (isFinite(p) && p > 0) return p;
  } catch (e) {
    Logger.log("Live price failed, using last close: " + e.message);
  }
  return fallback;
}

// ====== VALIDATION HELPERS ======
function isNum(x) {
  return typeof x === "number" && isFinite(x);
}

function isValidCandles(candles, minLen) {
  if (!Array.isArray(candles) || candles.length < minLen) return false;
  return candles.every(function (c) {
    return c && isNum(c.open) && isNum(c.high) && isNum(c.low) && isNum(c.close);
  });
}

// ====== 4. INDICATORS (Wilder smoothing) ======
// All indicators return NaN (or null for analyzeTimeframe) on bad input instead of throwing.
function calculateEMA(values, period) {
  if (!Array.isArray(values) || !(period > 0) || values.length < period) return NaN;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce(function (a, b) { return a + b; }, 0) / period;
  for (let i = period; i < values.length; i++) {
    ema = (values[i] - ema) * k + ema;
  }
  return ema;
}

function calculateRSI(closes, period) {
  if (!Array.isArray(closes) || !(period > 0) || closes.length < period + 1) return NaN;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const ch = closes[i] - closes[i - 1];
    if (ch > 0) gain += ch; else loss -= ch;
  }
  gain /= period;
  loss /= period;
  for (let i = period + 1; i < closes.length; i++) {
    const ch = closes[i] - closes[i - 1];
    gain = (gain * (period - 1) + (ch > 0 ? ch : 0)) / period;
    loss = (loss * (period - 1) + (ch < 0 ? -ch : 0)) / period;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

function calculateATR(candles, period) {
  if (!isValidCandles(candles, period + 1)) return NaN;
  const tr = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i], pc = candles[i - 1].close;
    tr.push(Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc)));
  }
  let atr = tr.slice(0, period).reduce(function (a, b) { return a + b; }, 0) / period;
  for (let i = period; i < tr.length; i++) {
    atr = (atr * (period - 1) + tr[i]) / period;
  }
  return atr;
}

function calculateADX(candles, period) {
  if (!isValidCandles(candles, period * 2 + 1)) return NaN;
  const n = candles.length;

  const tr = [], pdm = [], mdm = [];
  for (let i = 1; i < n; i++) {
    const c = candles[i], p = candles[i - 1];
    const up = c.high - p.high;
    const down = p.low - c.low;
    pdm.push(up > down && up > 0 ? up : 0);
    mdm.push(down > up && down > 0 ? down : 0);
    tr.push(Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)));
  }

  let trS = 0, pS = 0, mS = 0;
  for (let i = 0; i < period; i++) { trS += tr[i]; pS += pdm[i]; mS += mdm[i]; }

  const dx = [];
  for (let i = period - 1; i < tr.length; i++) {
    if (i >= period) {
      trS = trS - trS / period + tr[i];
      pS = pS - pS / period + pdm[i];
      mS = mS - mS / period + mdm[i];
    }
    const pdi = trS === 0 ? 0 : 100 * pS / trS;
    const mdi = trS === 0 ? 0 : 100 * mS / trS;
    const denom = pdi + mdi;
    dx.push(denom === 0 ? 0 : 100 * Math.abs(pdi - mdi) / denom);
  }
  if (dx.length < period) return NaN;

  let adx = dx.slice(0, period).reduce(function (a, b) { return a + b; }, 0) / period;
  for (let i = period; i < dx.length; i++) {
    adx = (adx * (period - 1) + dx[i]) / period;
  }
  return adx;
}

// Returns null when candle data is missing or invalid
function analyzeTimeframe(candles) {
  if (!isValidCandles(candles, 30)) return null;
  const closes = candles.map(function (c) { return c.close; });
  const ema9 = calculateEMA(closes, 9);
  const ema21 = calculateEMA(closes, 21);
  let trend = "SIDEWAYS";
  if (ema9 > ema21) trend = "BULLISH";
  if (ema9 < ema21) trend = "BEARISH";   // NaN comparisons leave it SIDEWAYS
  return {
    trend: trend,
    ema9: ema9,
    ema21: ema21,
    adx: calculateADX(candles, 14),
    rsi: calculateRSI(closes, 14),
    atr: calculateATR(candles, 14),
    candles: candles,
    latest: candles[candles.length - 1]
  };
}

// ====== 5. TRADE LEVELS ======
// Swing highs and lows: a swing high is higher than the 2 candles on each side (lows are the mirror image).
function findSwings(candles, left, right) {
  const highs = [], lows = [];
  for (let i = left; i < candles.length - right; i++) {
    let isHigh = true, isLow = true;
    for (let j = 1; j <= left; j++) {
      if (!(candles[i].high > candles[i - j].high)) isHigh = false;
      if (!(candles[i].low < candles[i - j].low)) isLow = false;
    }
    for (let j = 1; j <= right; j++) {
      if (!(candles[i].high >= candles[i + j].high)) isHigh = false;
      if (!(candles[i].low <= candles[i + j].low)) isLow = false;
    }
    if (isHigh) highs.push({ i: i, price: candles[i].high });
    if (isLow) lows.push({ i: i, price: candles[i].low });
  }
  return { highs: highs, lows: lows };
}

function calculateTradeLevels(signal, h1, livePrice) {
  if (!isFinite(livePrice) || livePrice <= 0) throw new Error("Invalid live price.");

  const dir = signal === "BUY" ? 1 : -1;
  const limitMode = CONFIG.ENTRY_MODE === "LIMIT";
  const offset = limitMode ? CONFIG.ENTRY_OFFSET : 0;

  // BUY LIMIT sits below the current price, SELL LIMIT sits above it.
  const entry = livePrice - dir * offset;
  const w = CONFIG.ENTRY_ZONE_WIDTH;
  let entryLow, entryHigh;
  if (limitMode) {
    entryLow = signal === "BUY" ? entry - w : entry;
    entryHigh = signal === "BUY" ? entry : entry + w;
  } else {
    // NOW: from slightly better than the market price out to the last price still worth entering
    entryLow = signal === "BUY" ? entry - w : entry - CONFIG.NOW_CHASE;
    entryHigh = signal === "BUY" ? entry + CONFIG.NOW_CHASE : entry + w;
  }

  let stopLoss, targets, risk;
  let roomR = null;      // distance to the next swing level, in multiples of the risk (STRUCTURE only)
  let nextLevel = null;

  if (CONFIG.LEVEL_MODE === "STRUCTURE") {
    if (!h1 || !isFinite(h1.atr) || h1.atr <= 0) throw new Error("Invalid ATR.");
    const recent = h1.candles.slice(-CONFIG.SWING_LOOKBACK);
    const sw = findSwings(recent, 2, 2);
    const buffer = CONFIG.SL_ATR_BUFFER * h1.atr;

    if (signal === "BUY") {
      const below = sw.lows.filter(function (x) { return x.price < entry; });
      const anchor = below.length
        ? below[below.length - 1].price                       // most recent swing low under price
        : Math.min.apply(null, recent.slice(-8).map(function (c) { return c.low; }));
      stopLoss = anchor - buffer;
    } else {
      const above = sw.highs.filter(function (x) { return x.price > entry; });
      const anchor = above.length
        ? above[above.length - 1].price                       // most recent swing high above price
        : Math.max.apply(null, recent.slice(-8).map(function (c) { return c.high; }));
      stopLoss = anchor + buffer;
    }

    risk = Math.abs(entry - stopLoss);
    const minRisk = CONFIG.MIN_RISK_ATR * h1.atr;
    if (risk < minRisk) {                                      // too tight: normal noise would hit it
      risk = minRisk;
      stopLoss = entry - dir * risk;
    }
    if (risk > CONFIG.MAX_RISK) {
      throw new Error("Stop loss would be $" + risk.toFixed(1) + " wide (limit $" + CONFIG.MAX_RISK + "). No safe entry.");
    }
    targets = CONFIG.R_TARGETS.map(function (r) { return entry + dir * risk * r; });

    // Room check: nearest swing level in the trade direction
    const ahead = signal === "BUY"
      ? sw.highs.filter(function (x) { return x.price > entry; }).map(function (x) { return x.price; })
      : sw.lows.filter(function (x) { return x.price < entry; }).map(function (x) { return x.price; });
    if (ahead.length) {
      nextLevel = signal === "BUY" ? Math.min.apply(null, ahead) : Math.max.apply(null, ahead);
      roomR = Math.abs(nextLevel - entry) / risk;
    }
  } else if (CONFIG.LEVEL_MODE === "FIXED") {
    risk = CONFIG.SL_DISTANCE;
    stopLoss = entry - dir * risk;
    targets = CONFIG.TP_DISTANCES.map(function (d) { return entry + dir * d; });
  } else {
    if (!h1 || !isFinite(h1.atr) || h1.atr <= 0) throw new Error("Invalid ATR.");
    risk = h1.atr * CONFIG.ATR_SL_MULT;
    stopLoss = entry - dir * risk;
    targets = CONFIG.RR_TARGETS.map(function (r) { return entry + dir * risk * r; });
  }

  if (!isFinite(risk) || risk <= 0) throw new Error("Invalid risk calculation.");

  return {
    orderType: signal + (limitMode ? " LIMIT" : " NOW"),
    livePrice: livePrice,
    entry: entry,
    entryLow: entryLow,
    entryHigh: entryHigh,
    stopLoss: stopLoss,
    targets: targets,
    risk: risk,
    roomR: roomR,
    nextLevel: nextLevel
  };
}

// Sample levels for previews and tests (falls back to fixed distances if the live structure gives no safe entry)
function sampleLevels(side, h1, live) {
  try {
    return calculateTradeLevels(side, h1, live);
  } catch (e) {
    Logger.log("Sample levels: structure levels not available now (" + e.message + "), using fixed distances.");
    const keep = CONFIG.LEVEL_MODE;
    CONFIG.LEVEL_MODE = "FIXED";
    try { return calculateTradeLevels(side, h1, live); } finally { CONFIG.LEVEL_MODE = keep; }
  }
}

// ====== 6. SIGNAL ENGINE (H1 + H4) ======
// Market structure on H1: higher highs + higher lows (BUY) or lower highs + lower lows (SELL)
function structureAgrees(signal, h1) {
  const sw = findSwings(h1.candles.slice(-CONFIG.SWING_LOOKBACK), 2, 2);
  if (sw.highs.length < 2 || sw.lows.length < 2) return false;
  const hA = sw.highs[sw.highs.length - 1].price, hB = sw.highs[sw.highs.length - 2].price;
  const lA = sw.lows[sw.lows.length - 1].price, lB = sw.lows[sw.lows.length - 2].price;
  return signal === "BUY" ? (hA > hB && lA > lB) : (hA < hB && lA < lB);
}

// Quality score out of 10. Returns { score, confirmed[], missing[] }
function qualityScore(signal, h1, h4, d1, levels) {
  const isBuy = signal === "BUY";
  const want = isBuy ? "BULLISH" : "BEARISH";
  const last = h1.latest;
  const hour = new Date().getUTCHours();

  // H4 trend strength: gap between EMA 9 and EMA 21 compared with the H4 ATR
  const gap4 = isBuy ? h4.ema9 - h4.ema21 : h4.ema21 - h4.ema9;
  let h4pts = 0;
  if (isNum(h4.atr) && h4.atr > 0) h4pts = gap4 >= 0.25 * h4.atr ? 2 : (gap4 >= 0.10 * h4.atr ? 1 : 0);

  const items = [
    { name: "D1 trend", pts: d1 && d1.trend === want ? 1 : 0, max: 1 },
    { name: "H4 strength", pts: h4pts, max: 2 },
    { name: "ADX " + (isFinite(h1.adx) ? h1.adx.toFixed(0) : "n/a"),
      pts: isFinite(h1.adx) && h1.adx >= CONFIG.ADX_MIN ? 1 : 0, max: 1 },
    { name: "Market structure", pts: structureAgrees(signal, h1) ? 1 : 0, max: 1 },
    { name: "Momentum candle",
      pts: (isBuy ? (last.close > last.open && last.close > h1.ema9)
                  : (last.close < last.open && last.close < h1.ema9)) ? 1 : 0, max: 1 },
    { name: "Not overextended",
      pts: isNum(h1.atr) && Math.abs(last.close - h1.ema21) <= CONFIG.MAX_EXTENSION_ATR * h1.atr ? 1 : 0, max: 1 },
    { name: "RSI zone",
      pts: (isBuy ? (h1.rsi >= 52 && h1.rsi <= 65) : (h1.rsi <= 48 && h1.rsi >= 35)) ? 1 : 0, max: 1 },
    { name: "Room to target",
      pts: (levels.roomR === undefined || levels.roomR === null || levels.roomR >= 2) ? 1 : 0, max: 1 },
    { name: "Peak hours",
      pts: hour >= CONFIG.SESSION_START_UTC && hour < CONFIG.SESSION_END_UTC ? 1 : 0, max: 1 }
  ];

  let score = 0;
  const confirmed = [], missing = [];
  items.forEach(function (it) {
    score += it.pts;
    if (it.pts === it.max) confirmed.push(it.name); else missing.push(it.name);
  });
  return { score: score, confirmed: confirmed, missing: missing };
}

function analyzeMarket() {
  const h1 = analyzeTimeframe(getCandles("1h", -1));   // refreshed right after each hourly close
  const h4 = analyzeTimeframe(getCandles("4h", 55));   // refreshed every ~55 min
  if (!h1 || !h4) {
    throw new Error("Missing or invalid H1/H4 candle data. Check the timeframe settings and Twelve Data response.");
  }

  let signal = "WAIT";
  let reason = "";

  // ---- Must-pass rules: H4 and H1 agree, RSI in range ----
  if (h4.trend === "SIDEWAYS" || h1.trend === "SIDEWAYS") {
    reason = "Trend is not clear yet.";
  } else if (h4.trend !== h1.trend) {
    reason = "H4 and H1 do not agree on direction.";
  } else if (h1.trend === "BULLISH") {
    if (h1.rsi <= 50) {
      reason = "Waiting for H1 bullish momentum (RSI above 50).";
    } else if (h1.rsi > CONFIG.MAX_H1_RSI_BUY) {
      reason = "H1 RSI is overbought. Waiting for a pullback.";
    } else {
      signal = "BUY";
    }
  } else if (h1.trend === "BEARISH") {
    if (h1.rsi >= 50) {
      reason = "Waiting for H1 bearish momentum (RSI below 50).";
    } else if (h1.rsi < CONFIG.MIN_H1_RSI_SELL) {
      reason = "H1 RSI is oversold. Waiting for a bounce.";
    } else {
      signal = "SELL";
    }
  }

  let d1 = null;
  let livePx = null;
  let levels = null;
  let score;
  let confirmed = [];

  if (signal !== "WAIT") {
    try {
      d1 = analyzeTimeframe(getCandles("1day", 360));
    } catch (e) {
      Logger.log("D1 data unavailable, that point is not given: " + e.message);
    }
    livePx = getLivePrice(h1.latest.close);
  }

  // ---- Price guard: do not buy into a falling market or sell into a rising one ----
  // The moving averages lag behind price, so after a drop they can still say "bullish".
  if (signal !== "WAIT" && CONFIG.PRICE_GUARD) {
    const isBuyG = signal === "BUY";
    const closesG = h1.candles.map(function (c) { return c.close; });
    const ema9Before = calculateEMA(closesG.slice(0, -3), 9);   // EMA 9 three candles ago
    const problems = [];
    if (isBuyG) {
      if (!(h1.latest.close > h1.ema21)) problems.push("last H1 close is below EMA 21");
      if (!(livePx > h1.ema21)) problems.push("live price is below EMA 21");
      if (!(h1.ema9 > ema9Before)) problems.push("EMA 9 is falling");
    } else {
      if (!(h1.latest.close < h1.ema21)) problems.push("last H1 close is above EMA 21");
      if (!(livePx < h1.ema21)) problems.push("live price is above EMA 21");
      if (!(h1.ema9 < ema9Before)) problems.push("EMA 9 is rising");
    }
    if (problems.length) {
      reason = "Price is not confirming the " + signal + ": " + problems.join("; ") + ".";
      signal = "WAIT";
    }
  }

  // ---- Levels from market structure (must give a safe stop) ----
  if (signal !== "WAIT") {
    try {
      levels = calculateTradeLevels(signal, h1, livePx);
    } catch (e) {
      signal = "WAIT";
      reason = e.message;
    }
  }

  // ---- Room check: the next support/resistance must not block TP1 ----
  if (signal !== "WAIT" && levels.roomR !== undefined && levels.roomR !== null && levels.roomR < 1) {
    reason = "The next " + (signal === "BUY" ? "resistance" : "support") + " at " + px(levels.nextLevel) +
             " is too close to reach TP1.";
    signal = "WAIT";
  }

  // ---- Quality score out of 10 ----
  if (signal !== "WAIT" && CONFIG.MIN_QUALITY > 0) {
    const q = qualityScore(signal, h1, h4, d1, levels);
    score = q.score;
    confirmed = q.confirmed;
    if (score < CONFIG.MIN_QUALITY) {
      reason = "Setup found, but quality is only " + score + "/10 (need " + CONFIG.MIN_QUALITY +
               "). Missing: " + q.missing.join(", ") + ".";
      signal = "WAIT";
    }
  }

  if (signal === "WAIT") levels = null;
  if (signal !== "WAIT" && !reason) reason = "H4 and H1 agree, quality confirmed.";

  return {
    signal: signal,
    reason: reason,
    levels: levels,
    h1RSI: h1.rsi,
    candleTime: h1.latest.datetime,
    score: score,
    total: 10,
    confirmed: confirmed,
    trends: { H1: h1.trend, H4: h4.trend, D1: d1 ? d1.trend : "n/a" },
    debug: {   // what the bot actually saw (shown by testGoldSignalEngine)
      lastClosedH1Candle: h1.latest.datetime,
      h1Close: h1.latest.close,
      h1Ema9: h1.ema9,
      h1Ema21: h1.ema21,
      h4Ema9: h4.ema9,
      h4Ema21: h4.ema21,
      livePrice: livePx
    }
  };
}

// ====== 7. MESSAGES ======
function formatWaitMessage(a) {
  if (!a || !a.trends || !isNum(a.h1RSI)) {
    Logger.log("formatWaitMessage: incomplete data, nothing sent.");
    return null;
  }
  return (
    "GOLD MARKET UPDATE\n\n" +
    "PAIR: " + CONFIG.SYMBOL + "\n" +
    "STATUS: WAIT 🟡\n" +
    "TIMEFRAME: H1 (H4 trend filter)\n" +
    "REASON: " + a.reason + "\n\n" +
    "H4: " + a.trends.H4 + "\n" +
    "H1: " + a.trends.H1 + "\n" +
    "H1 RSI: " + a.h1RSI.toFixed(1) + "\n\n" +
    "No trade recommended right now."
  );
}

// How long a signal stays valid: a few hours for pending orders, minutes for "NOW" signals
function entryDeadlineMs(nowMs) {
  return CONFIG.ENTRY_MODE === "LIMIT"
    ? nowMs + CONFIG.ENTRY_VALID_HOURS * 3600000
    : nowMs + CONFIG.NOW_VALID_MIN * 60000;
}

// Short, colourful signal. Prices are in <code> so you can tap a price to copy it.
// Returns null (and sends nothing) if the signal data is incomplete.
function formatSignalMessage(a) {
  if (!a || !a.levels || !Array.isArray(a.levels.targets) ||
      a.levels.targets.length < 2 || !isNum(a.levels.entryLow) ||
      !isNum(a.levels.entryHigh) || !isNum(a.levels.stopLoss) ||
      !isNum(a.levels.livePrice)) {
    Logger.log("formatSignalMessage: incomplete signal data, nothing sent.");
    return null;
  }
  const L = a.levels;
  const pair = CONFIG.SYMBOL.replace("/", "");
  const isBuy = a.signal === "BUY";
  const isLimit = CONFIG.ENTRY_MODE === "LIMIT";
  const nowMs = Date.now();
  const tz = CONFIG.DISPLAY_TZ;
  const sentAt = Utilities.formatDate(new Date(nowMs), tz, "HH:mm");
  const until = Utilities.formatDate(new Date(entryDeadlineMs(nowMs)), tz, "HH:mm");
  const c = function (n) { return "<code>" + px(n) + "</code>"; };

  const headline = isLimit ? "CONFIRMED TRADE" : "CONFIRMED TRADE NOW";
  const icon = isBuy ? "📈" : "📉";
  const stars = isNum(a.score) ? " · ⭐ " + a.score + "/" + (a.total || 10) : "";

  let entryBlock, lastLine;
  if (isLimit) {
    entryBlock = "🔵 Market price: " + c(L.livePrice) + "\n" +
                 "🟡 Entry zone: " + c(L.entryLow) + " – " + c(L.entryHigh) + "\n\n";
    lastLine = "⏳ Pending order. Cancel it after " + until + ".";
  } else {
    const limitPrice = isBuy ? L.entryHigh : L.entryLow;
    entryBlock = "🔵 Entry: " + c(L.livePrice) + "\n" +
                 "🟡 Enter only " + (isBuy ? "up to: " : "down to: ") + c(limitPrice) + "\n\n";
    lastLine = "⏱ Valid until " + until + ". Skip it if price is already past the limit.";
  }

  const tps = L.targets.map(function (t, i) { return "✅ TP" + (i + 1) + ": " + c(t); }).join("\n");
  const riskLine = isNum(L.risk) ? "🛡 Stop distance: $" + px(L.risk) + "\n" : "";

  return (
    "✅ <b>" + headline + "</b> ✅\n" +
    icon + " <b>" + pair + " · " + a.signal + (isLimit ? " LIMIT" : "") + " · H1</b>" + stars + "\n\n" +
    entryBlock +
    "🔴 Stop loss: " + c(L.stopLoss) + "\n" +
    riskLine +
    tps + "\n\n" +
    "🕐 " + sentAt + " " + CONFIG.DISPLAY_TZ_LABEL + "\n" +
    lastLine
  );
}

// ====== 8. MARKET HOURS (UTC) ======
function isMarketOpen() {
  const now = new Date();
  const day = now.getUTCDay();
  const hour = now.getUTCHours();
  if (day === 6) return false;
  if (day === 5 && hour >= 22) return false;
  if (day === 0 && hour < 22) return false;
  return true;
}

// Signals are only allowed on weekdays inside the hours set in CONFIG (and while the market is open)
function isSignalTime() {
  if (!isMarketOpen()) return false;
  const now = new Date();
  const day = now.getUTCDay();      // 0 = Sunday ... 6 = Saturday
  const hour = now.getUTCHours();
  if (day === 0 || day === 6) return false;
  const end = day === 5 ? CONFIG.FRIDAY_END_UTC : CONFIG.SIGNAL_END_UTC;
  return hour >= CONFIG.SIGNAL_START_UTC && hour < end;
}

// ====== 9. MAIN FUNCTION (called by the trigger) ======
function hourStartMs(ms) { return Math.floor(ms / 3600000) * 3600000; }

function runGoldAnalysis() {
  // ---- Cheap exit: keeps the 1-minute trigger light ----
  // Nothing new happens between hourly candle closes, so after this hour's check
  // is done the bot only wakes up fully if there is a signal to follow.
  const nowMs = Date.now();
  const hourKey = utcString(hourStartMs(nowMs));                   // e.g. "2026-12-09 16:00:00"
  const expectedCandle = utcString(hourStartMs(nowMs) - 3600000);  // label of the last closed H1 candle
  const stored = PropertiesService.getScriptProperties().getProperties();
  const hourDone = stored.ANALYZED_HOUR === hourKey;
  const hasActive = !!stored.ACTIVE_SIGNALS && stored.ACTIVE_SIGNALS !== "[]";
  if ((hourDone || !isSignalTime()) && !hasActive) return;

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) {
    Logger.log("Another run is in progress.");
    return;
  }

  let analyzed = false;
  let fresh = false;
  let failed = false;

  try {
    // Result alerts for signals already sent (has its own 5-minute throttle)
    try { trackSignals(); } catch (e) { Logger.log("Tracking error: " + e.message); }

    if (hourDone || !isSignalTime()) return;   // only following signals right now

    const a = analyzeMarket();
    analyzed = true;
    fresh = a.candleTime === expectedCandle;   // true once the newest closed candle is in

    // Stale data guard: an old newest candle means the market is closed or on holiday
    const candleEndMs = Date.parse(String(a.candleTime).replace(" ", "T") + "Z") + 3600000;
    if (isFinite(candleEndMs) && nowMs - candleEndMs > CONFIG.STALE_DATA_MAX_HOURS * 3600000) {
      Logger.log("Market data is not updating (last closed candle " + a.candleTime + "). No signal.");
      PropertiesService.getScriptProperties().setProperty("ANALYZED_HOUR", hourKey);
      return;
    }
    const props = PropertiesService.getScriptProperties();

    // Cooldown: no new signal in the same direction for a few hours.
    // The clock restarts when a signal ends in a stop loss.
    if (a.signal !== "WAIT" && CONFIG.COOLDOWN_HOURS > 0) {
      const lastSame = Number(props.getProperty("LAST_SIGNAL_TIME_" + a.signal) || 0);
      const leftMs = CONFIG.COOLDOWN_HOURS * 3600000 - (Date.now() - lastSame);
      if (leftMs > 0) {
        a.reason = "Cooldown: a " + a.signal + " signal was sent or stopped out recently. " +
                   "Next one possible in about " + Math.ceil(leftMs / 60000) + " min.";
        a.signal = "WAIT";
      }
    }

    if (a.signal === "WAIT") {
      if (!CONFIG.SEND_WAIT_UPDATES) {
        Logger.log("WAIT: " + a.reason);
        return;
      }
      // One WAIT update per closed H1 candle
      if (a.candleTime !== props.getProperty("LAST_WAIT_KEY")) {
        const waitMsg = formatWaitMessage(a);
        if (waitMsg) {
          sendTelegramMessage(waitMsg);
          props.setProperty("LAST_WAIT_KEY", a.candleTime);
          Logger.log("WAIT update sent: " + a.reason);
        }
      } else {
        Logger.log("WAIT update for this hour already sent.");
      }
      return;
    }

    // One signal per closed H1 candle
    const key = a.candleTime + "_" + a.signal;
    if (key === props.getProperty("LAST_SIGNAL_KEY")) {
      Logger.log("Signal for this H1 candle already sent.");
      return;
    }
    const msg = formatSignalMessage(a);
    if (!msg) return;
    sendTelegramMessage(msg, true);
    saveLatestSignal(a);
    try { registerSignal(a); } catch (e) { Logger.log("Register error: " + e.message); }
    props.setProperty("LAST_SIGNAL_KEY", key);
    props.setProperty("LAST_SIGNAL_TIME_" + a.signal, String(Date.now()));
    Logger.log("Signal sent: " + a.signal);

  } catch (err) {
    failed = true;
    Logger.log("ERROR: " + err.message);
    // Configuration errors: stop retrying every minute for the rest of this hour
    if (/Unsupported interval|Missing or invalid H1\/H4/.test(err.message)) {
      PropertiesService.getScriptProperties().setProperty("ANALYZED_HOUR", hourKey);
    }
    reportError(err.message);
  } finally {
    try {
      finishRun(analyzed && !failed, fresh, hourKey);
    } catch (e) {
      Logger.log("Finish error: " + e.message);
    }
    lock.releaseLock();
  }
}

// Marks the hour as done and announces recovery after an error period
function finishRun(success, fresh, hourKey) {
  if (!success) return;
  const p = PropertiesService.getScriptProperties();
  if (fresh) p.setProperty("ANALYZED_HOUR", hourKey);
  if (p.getProperty("BOT_IN_ERROR") === "1") {
    p.deleteProperty("BOT_IN_ERROR");
    sendAdminAlert("✅ Gold bot is working again.");
  }
}

// ====== ERROR ALERTS (sent ONLY to you, never to the channel) ======
// Goes to TELEGRAM_ADMIN_CHAT_ID if you set it, otherwise to the FIRST id in TELEGRAM_CHAT_ID.
function sendAdminAlert(text) {
  const token = getProp("TELEGRAM_BOT_TOKEN");
  const adminId = (getProp("TELEGRAM_ADMIN_CHAT_ID") || "").trim() ||
    String(getProp("TELEGRAM_CHAT_ID") || "").split(",").map(function (x) { return x.trim(); }).filter(Boolean)[0];
  if (!token || !adminId) return;
  try {
    sendTelegramTo(token, adminId, text);
  } catch (e) {
    Logger.log("Admin alert failed: " + e.message);
  }
}

// At most one alert every 3 hours, so a long outage does not flood you
function reportError(msg) {
  try {
    const props = PropertiesService.getScriptProperties();
    props.setProperty("BOT_IN_ERROR", "1");
    const now = Date.now();
    const last = Number(props.getProperty("LAST_ERROR_ALERT") || 0);
    if (now - last < 3 * 3600000) return;
    props.setProperty("LAST_ERROR_ALERT", String(now));

    let hint = "";
    if (/credit|limit|quota/i.test(msg)) {
      hint = "\n\nThis looks like a daily limit. Twelve Data credits reset at 00:00 GMT.";
    }
    sendAdminAlert("⚠️ Gold bot problem\n" + msg + hint +
      "\n\nTwelve Data calls counted today: " + apiCallsToday() + " (free plan limit: 800).");
  } catch (e) {
    Logger.log("reportError failed: " + e.message);
  }
}

// ====== TWELVE DATA CALL COUNTER ======
function countApiCall() {
  try {
    const p = PropertiesService.getScriptProperties();
    const today = Utilities.formatDate(new Date(), "UTC", "yyyy-MM-dd");
    let u = {};
    try { u = JSON.parse(p.getProperty("API_USAGE") || "{}"); } catch (e) { u = {}; }
    if (u.date !== today) u = { date: today, count: 0 };
    u.count++;
    p.setProperty("API_USAGE", JSON.stringify(u));
  } catch (e) { /* counting must never break the bot */ }
}

function apiCallsToday() {
  try {
    const u = JSON.parse(getProp("API_USAGE") || "{}");
    const today = Utilities.formatDate(new Date(), "UTC", "yyyy-MM-dd");
    return u.date === today ? u.count : 0;
  } catch (e) { return 0; }
}

function showApiUsage() {
  Logger.log("Twelve Data calls made by this bot today (UTC): " + apiCallsToday());
}

// Sends a test of the error alert to you only
function testAdminAlert() {
  sendAdminAlert("✅ Test: if the bot ever has a problem, the alert will arrive here.");
  Logger.log("Admin alert test sent.");
}

// ====== 10. TRIGGER SETUP ======
function setupTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "runGoldAnalysis") ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger("runGoldAnalysis").timeBased().everyMinutes(1).create();
  Logger.log("Trigger created: runGoldAnalysis every minute.");
}

function stopBot() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "runGoldAnalysis") ScriptApp.deleteTrigger(t);
  });
  Logger.log("Bot stopped. Trigger removed.");
}

// ====== 11. TESTS ======
function testGoldDataConnection() {
  ["1h", "4h"].forEach(function (i) {
    Logger.log(i + " closed candles: " + getCandles(i, 0).length);
  });
}

// Easy test for the data feed: shows the last closed H1 candle the bot reads
function testGetCandles() {
  const c = getCandles("1h", 0);
  Logger.log("H1 closed candles received: " + c.length);
  Logger.log("Last closed H1 candle: " + JSON.stringify(c[c.length - 1]));
  Logger.log("Live price now: " + getLivePrice(null));
}

function testGoldSignalEngine() {
  Logger.log(JSON.stringify(analyzeMarket(), null, 2));
}

// Sends the current status right now (signal or WAIT), even if the market is closed
function sendGoldStatusNow() {
  const a = analyzeMarket();
  if (a.signal === "WAIT") {
    const waitMsg = formatWaitMessage(a);
    if (waitMsg) sendTelegramMessage(waitMsg);
  } else {
    const msg = formatSignalMessage(a);
    if (msg) sendTelegramMessage(msg, true);
  }
  Logger.log("Manual update sent: " + a.signal);
}

// Sends a sample signal so you can see the layout (not a real signal)
function previewSignalFormat() {
  const h1 = analyzeTimeframe(getCandles("1h", 0));
  if (!h1) throw new Error("No usable H1 candles for the preview.");
  const live = getLivePrice(h1.latest.close);
  const fake = {
    signal: "SELL",
    h1RSI: 42,
    score: 9,
    total: 10,
    confirmed: ["D1 trend", "H4 strength", "Market structure", "Momentum candle"],
    trends: { H1: "BEARISH", H4: "BEARISH" },
    levels: sampleLevels("SELL", h1, live)
  };
  const msg = formatSignalMessage(fake);
  if (!msg) throw new Error("Preview data incomplete, nothing sent.");
  sendTelegramMessage("(PREVIEW ONLY, NOT A REAL SIGNAL)\n\n" + msg, true);
  Logger.log("Preview sent.");
}

// ====== 12. MT5 EA LINK (web app) ======
// The EA reads the latest signal from this script's web app link.
// Format: ID|SIDE|TYPE|ENTRY_LOW|ENTRY_HIGH|SL|TP1|TP2|EXPIRY|TP3
// (ID and EXPIRY are Unix seconds, UTC). TYPE is LIMIT or NOW.

// Run once. Creates a secret key and shows it in the log.
function createEASecret() {
  const secret = Utilities.getUuid().replace(/-/g, "");
  PropertiesService.getScriptProperties().setProperty("EA_SECRET", secret);
  Logger.log("EA_SECRET created: " + secret);
}

function saveLatestSignal(a) {
  const d = CONFIG.DECIMALS;
  const L = a.levels;
  const nowMs = Date.now();
  const expiryMs = entryDeadlineMs(nowMs);
  const type = CONFIG.ENTRY_MODE === "LIMIT" ? "LIMIT" : "NOW";

  // TP3 is added at the END so an older EA (which reads 9 fields) keeps working
  const line = [
    Math.floor(nowMs / 1000),
    a.signal,
    type,
    L.entryLow.toFixed(d),
    L.entryHigh.toFixed(d),
    L.stopLoss.toFixed(d),
    L.targets[0].toFixed(d),
    L.targets[1].toFixed(d),
    Math.floor(expiryMs / 1000),
    isNum(L.targets[2]) ? L.targets[2].toFixed(d) : ""
  ].join("|");

  PropertiesService.getScriptProperties().setProperty("LATEST_SIGNAL", line);
  Logger.log("Latest signal saved for EA: " + line);
}

// Web app entry point. Requires ?key=YOUR_EA_SECRET
function doGet(e) {
  const secret = getProp("EA_SECRET");
  const given = e && e.parameter ? e.parameter.key : "";
  if (!secret || given !== secret) {
    return ContentService.createTextOutput("DENIED");
  }
  return ContentService.createTextOutput(getProp("LATEST_SIGNAL") || "NONE");
}

// DEMO ACCOUNT ONLY: creates a fake SELL signal so you can test the EA
// without waiting for a real one. The EA WILL place orders for it.
function createTestSignal() {
  const h1 = analyzeTimeframe(getCandles("1h", 0));
  if (!h1) throw new Error("No usable H1 candles for the test signal.");
  const live = getLivePrice(h1.latest.close);
  saveLatestSignal({
    signal: "SELL",
    levels: sampleLevels("SELL", h1, live)
  });
}

// Clears the stored signal (the EA will see NONE)
function clearLatestSignal() {
  PropertiesService.getScriptProperties().deleteProperty("LATEST_SIGNAL");
  Logger.log("Latest signal cleared.");
}

// ====== 13. RESULT TRACKING (Telegram alerts + Google Sheet log) ======
// After each signal the bot checks 5-minute candles (about once every 5 minutes)
// and tells you: entry filled / TP1 hit / TP2 hit / stop loss hit / expired.
// NOTE: results are estimated from the data feed's 5-minute candles, not from
// your broker's exact prices. If one candle touches both the stop loss and a
// target, the stop loss is assumed to come first (the cautious assumption).
const TRACK_EVERY_MIN = 5;

function rnd(x) { return Number(Number(x).toFixed(CONFIG.DECIMALS)); }
function px(x) { return Number(x).toFixed(CONFIG.DECIMALS); }
function utcString(ms) { return Utilities.formatDate(new Date(ms), "UTC", "yyyy-MM-dd HH:mm:ss"); }
function utcShort(ms) { return Utilities.formatDate(new Date(ms), "UTC", "yyyy-MM-dd HH:mm"); }
function orderPriceOf(s) { return s.side === "BUY" ? s.entryHigh : s.entryLow; }

function loadActive() {
  try { return JSON.parse(getProp("ACTIVE_SIGNALS") || "[]"); } catch (e) { return []; }
}
function saveActive(list) {
  PropertiesService.getScriptProperties().setProperty("ACTIVE_SIGNALS", JSON.stringify(list));
}

// Google Sheet log (created automatically the first time)
const SUMMARY_ROWS = [
  ["Full wins (last target reached)", '=COUNTIF(Signals!I:I,"TP3*")+COUNTIF(Signals!I:I,"TP2 (full*")'],
  ["Partial (TP1 or TP2, then stop loss)", '=COUNTIF(Signals!I:I,"TP1 then*")+COUNTIF(Signals!I:I,"TP2 then*")'],
  ["Full losses (stop loss)", '=COUNTIF(Signals!I:I,"STOP LOSS")'],
  ["Not filled (expired or missed)", '=COUNTIF(Signals!I:I,"EXPIRED*")+COUNTIF(Signals!I:I,"MISSED*")'],
  ["Still pending or open", '=COUNTIF(Signals!I:I,"PENDING")+COUNTIF(Signals!I:I,"OPEN")'],
  ["Net price points (all trades)", '=SUM(Signals!L:L)']
];

function getLogSheet() {
  const props = PropertiesService.getScriptProperties();
  let ss = null;
  const id = props.getProperty("LOG_SHEET_ID");
  if (id) {
    try { ss = SpreadsheetApp.openById(id); } catch (e) { ss = null; }
  }
  if (!ss) {
    ss = SpreadsheetApp.create("Gold Signal Pro - Results");
    props.setProperty("LOG_SHEET_ID", ss.getId());

    const sh = ss.getSheets()[0];
    sh.setName("Signals");
    sh.appendRow(["Signal ID", "Sent (GMT)", "Side", "Type", "Entry", "Stop Loss",
                  "TP1", "TP2", "Result", "Leg 1 points", "Leg 2 points",
                  "Net points", "Closed (GMT)", "TP3", "Leg 3 points"]);
    sh.setFrozenRows(1);

    const sum = ss.insertSheet("Summary");
    sum.getRange("A1:B6").setValues(SUMMARY_ROWS);
    sum.setColumnWidth(1, 300);
  }
  return ss.getSheetByName("Signals") || ss.getSheets()[0];
}

// Run this ONCE by hand after updating: creates/updates the sheet layout and asks Google for permission.
function setupResultSheet() {
  const sh = getLogSheet();
  const ss = sh.getParent();
  if (String(sh.getRange(1, 14).getValue()) === "") {
    sh.getRange(1, 14, 1, 2).setValues([["TP3", "Leg 3 points"]]);   // columns for the third target
  }
  const sum = ss.getSheetByName("Summary") || ss.insertSheet("Summary");
  sum.getRange("A1:B6").setValues(SUMMARY_ROWS);                     // refresh the summary formulas
  sum.setColumnWidth(1, 300);
  Logger.log("Results sheet: " + ss.getUrl());
}

// Called when a real signal is sent
function registerSignal(a) {
  const L = a.levels;
  const nowMs = Date.now();
  const limitMode = CONFIG.ENTRY_MODE === "LIMIT";

  const s = {
    id: Math.floor(nowMs / 1000),
    side: a.signal,
    type: limitMode ? "LIMIT" : "NOW",
    entryLow: L.entryLow,
    entryHigh: L.entryHigh,
    sl: L.stopLoss,
    tp1: L.targets[0],
    tp2: L.targets[1],
    tp3: isNum(L.targets[2]) ? L.targets[2] : undefined,
    sentMs: nowMs,
    expiryMs: entryDeadlineMs(nowMs),
    status: limitMode ? "PENDING" : "OPEN",
    tp1Hit: false,
    tp2Hit: false,
    row: 0
  };
  if (!limitMode) {
    s.fillPrice = L.entry;   // NOW: assume entry at the signal price
    s.fillCandle = utcString(nowMs);
  }

  try {
    const sh = getLogSheet();
    sh.appendRow([s.id, utcShort(nowMs), s.side, s.type,
                  rnd(s.fillPrice !== undefined ? s.fillPrice : orderPriceOf(s)),
                  rnd(s.sl), rnd(s.tp1), rnd(s.tp2), s.status, "", "", "", "",
                  s.tp3 !== undefined ? rnd(s.tp3) : "", ""]);
    s.row = sh.getLastRow();
  } catch (e) {
    Logger.log("Sheet log failed (run setupResultSheet once to give permission): " + e.message);
  }

  const list = loadActive();
  list.push(s);
  saveActive(list);
}

// Recent candles INCLUDING the one still forming
function getRecentCandles(interval, size) {
  const apiKey = getProp("TWELVE_DATA_API_KEY");
  if (!apiKey) throw new Error("Missing Twelve Data API key.");
  if (SUPPORTED_INTERVALS.indexOf(interval) === -1) {
    throw new Error("Unsupported interval '" + interval + "' (tracking).");
  }
  const url = "https://api.twelvedata.com/time_series" +
    "?symbol=" + encodeURIComponent(CONFIG.SYMBOL) +
    "&interval=" + encodeURIComponent(interval) +
    "&outputsize=" + size + "&timezone=UTC&apikey=" + encodeURIComponent(apiKey);
  countApiCall();
  const data = JSON.parse(UrlFetchApp.fetch(url, { muteHttpExceptions: true }).getContentText());
  if (!data.values || !Array.isArray(data.values)) {
    throw new Error("Twelve Data error (tracking): " + (data.message || "no data"));
  }
  return data.values
    .map(function (v) {
      return { datetime: v.datetime, open: Number(v.open), high: Number(v.high),
               low: Number(v.low), close: Number(v.close) };
    })
    .sort(function (a, b) { return a.datetime < b.datetime ? -1 : a.datetime > b.datetime ? 1 : 0; });
}

// Decides what happened to one signal. Updates the signal and returns messages to send.
// Works with 3 targets (and still understands older 2-target signals).
function evaluateSignal(s, candles) {
  const events = [];
  if (!isValidCandles(candles, 1)) return events;   // no usable data: change nothing this round
  const isBuy = s.side === "BUY";
  const hasTp3 = isNum(s.tp3);
  const orderPrice = orderPriceOf(s);
  const sentStr = utcString(s.sentMs);
  const expStr = utcString(s.expiryMs);
  const name = CONFIG.SYMBOL.replace("/", "") + " " + s.side + (s.type === "LIMIT" ? " LIMIT" : "");
  const sentLabel = Utilities.formatDate(new Date(s.sentMs), CONFIG.DISPLAY_TZ, "HH:mm");
  const head = name + " (sent " + sentLabel + " " + CONFIG.DISPLAY_TZ_LABEL + ")\n";
  const move = function (price) { return isBuy ? price - s.fillPrice : s.fillPrice - price; };
  const reach = function (c, level) { return isBuy ? c.high >= level : c.low <= level; };
  const targetsText = "TP1: " + px(s.tp1) + " | TP2: " + px(s.tp2) + (hasTp3 ? " | TP3: " + px(s.tp3) : "");

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (c.datetime <= sentStr) continue;

    if (s.status === "PENDING") {
      if (c.datetime >= expStr) break;   // order time is over (handled below)
      const filled = isBuy ? c.low <= orderPrice : c.high >= orderPrice;
      if (filled) {
        s.status = "OPEN";
        s.fillPrice = orderPrice;
        s.fillCandle = c.datetime;
        events.push("✅ ENTRY FILLED\n" + head +
          "Entry: about " + px(orderPrice) + "\nStop loss: " + px(s.sl) + "\n" + targetsText);
      } else if (reach(c, s.tp1)) {
        s.status = "ENDED";
        s.result = "MISSED (TP1 reached without filling)";
        events.push("⚠️ MISSED\n" + head +
          "Price reached TP1 without filling your entry. Cancel the pending order if it is still active.");
        break;
      }
      continue;   // targets and stop are checked from the next candle
    }

    if (s.status === "OPEN") {
      if (c.datetime <= s.fillCandle) continue;

      // Stop loss first (the cautious assumption when one candle touches both)
      const slHit = isBuy ? c.low <= s.sl : c.high >= s.sl;
      if (slHit) {
        s.status = "DONE";
        s.leg1 = move(s.tp1Hit ? s.tp1 : s.sl);
        s.leg2 = move(s.tp2Hit ? s.tp2 : s.sl);
        if (hasTp3) s.leg3 = move(s.sl);
        s.result = s.tp2Hit ? "TP2 then STOP LOSS" : (s.tp1Hit ? "TP1 then STOP LOSS" : "STOP LOSS");
        events.push("🛑 STOP LOSS HIT\n" + head + "Stop loss: " + px(s.sl) +
          (s.tp1Hit ? "\nEarlier targets were reached, so those parts won and the rest lost." : ""));
        break;
      }

      if (!s.tp1Hit && reach(c, s.tp1)) {
        s.tp1Hit = true;
        events.push("🎯 TP1 HIT\n" + head + "TP1: " + px(s.tp1) + "\nNext: TP2 " + px(s.tp2));
      }
      if (s.tp1Hit && !s.tp2Hit && reach(c, s.tp2)) {
        s.tp2Hit = true;
        if (!hasTp3) {
          s.status = "DONE";
          s.leg1 = move(s.tp1);
          s.leg2 = move(s.tp2);
          s.result = "TP2 (full win)";
          events.push("🏆 TP2 HIT\n" + head + "TP2: " + px(s.tp2) + "\nBoth targets reached.");
          break;
        }
        events.push("🎯 TP2 HIT\n" + head + "TP2: " + px(s.tp2) + "\nNext: TP3 " + px(s.tp3));
      }
      if (hasTp3 && s.tp2Hit && reach(c, s.tp3)) {
        s.status = "DONE";
        s.leg1 = move(s.tp1);
        s.leg2 = move(s.tp2);
        s.leg3 = move(s.tp3);
        s.result = "TP3 (full win)";
        events.push("🏆 TP3 HIT\n" + head + "TP3: " + px(s.tp3) + "\nAll three targets reached.");
        break;
      }
    }
  }

  if (s.status === "PENDING" && Date.now() >= s.expiryMs) {
    s.status = "ENDED";
    s.result = "EXPIRED (not filled)";
    events.push("⌛ EXPIRED\n" + head +
      "The entry was not reached in time. Cancel the pending order if it is still active.");
  }
  return events;
}

// Writes the final result into the Google Sheet row
function finishLog(s) {
  if (!s.row) return;
  try {
    const sh = getLogSheet();
    const has = s.leg1 !== undefined && s.leg2 !== undefined;
    const net = has ? s.leg1 + s.leg2 + (s.leg3 !== undefined ? s.leg3 : 0) : "";
    sh.getRange(s.row, 9, 1, 5).setValues([[
      s.result || s.status,
      has ? rnd(s.leg1) : "",
      has ? rnd(s.leg2) : "",
      has ? rnd(net) : "",
      utcShort(Date.now())
    ]]);
    if (s.leg3 !== undefined) sh.getRange(s.row, 15).setValue(rnd(s.leg3));
  } catch (e) {
    Logger.log("Sheet update failed: " + e.message);
  }
}

function trackSignals() {
  const props = PropertiesService.getScriptProperties();
  const list = loadActive();
  if (!list.length) return;

  const now = Date.now();
  const last = Number(props.getProperty("LAST_TRACK_TIME") || 0);
  if (now - last < (TRACK_EVERY_MIN - 0.5) * 60000) return;
  props.setProperty("LAST_TRACK_TIME", String(now));

  const oldest = Math.min.apply(null, list.map(function (s) { return s.sentMs; }));
  const size = Math.max(12, Math.min(1000, Math.ceil((now - oldest) / 300000) + 3));
  const candles = getRecentCandles("5min", size);

  const stillActive = [];
  list.forEach(function (s) {
    const events = evaluateSignal(s, candles);

    // Safety: stop following a trade after 48 hours
    if (s.status === "OPEN" && now - s.sentMs > 48 * 3600000) {
      s.status = "ENDED";
      s.result = "UNRESOLVED after 48h";
      events.push("ℹ️ " + CONFIG.SYMBOL.replace("/", "") + " " + s.side +
        ": no target or stop loss was hit within 48 hours. The bot stopped tracking this signal.");
    }

    events.forEach(function (text) {
      try { sendTelegramMessage(text); } catch (err) { Logger.log("Alert failed: " + err.message); }
    });

    if (s.status === "DONE" && /STOP LOSS/.test(s.result || "")) {
      props.setProperty("LAST_SIGNAL_TIME_" + s.side, String(Date.now()));   // restart the cooldown after a loss
    }
    if (s.status === "DONE" || s.status === "ENDED") finishLog(s);
    else stillActive.push(s);
  });
  saveActive(stillActive);
}

// Handy tools
function showActiveSignals() { Logger.log(JSON.stringify(loadActive(), null, 2)); }
function clearActiveSignals() { saveActive([]); Logger.log("Tracking list cleared."); }

// Sends all current settings to you (admin chat) in a readable list
function showSettings() {
  const lines = Object.keys(CONFIG).map(function (k) {
    return k + ": " + JSON.stringify(CONFIG[k]);
  });
  const text = "GOLD BOT SETTINGS\n\n" + lines.join("\n");
  Logger.log(text);
  sendAdminAlert(text);
}
