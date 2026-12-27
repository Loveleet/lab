import moment from "moment";
import { getRobustSymbolOptional } from "./tradeSymbolUtils";

export const parseHedge = (hedgeValue) => {
  if (hedgeValue === true || hedgeValue === "true" || hedgeValue === 1 || hedgeValue === "1") return true;
  if (
    hedgeValue === false ||
    hedgeValue === "false" ||
    hedgeValue === 0 ||
    hedgeValue === "0" ||
    hedgeValue === null ||
    hedgeValue === undefined
  ) {
    return false;
  }
  if (typeof hedgeValue === "string") {
    const numValue = parseFloat(hedgeValue);
    return !Number.isNaN(numValue) && numValue > 0;
  }
  return false;
};

export function getTradeType(trade) {
  return String(trade?.type ?? trade?.Type ?? "").trim().toLowerCase();
}

export function isClosedTradeType(trade) {
  const type = getTradeType(trade);
  return type === "close" || type === "hedge_close";
}

/** Open / active trades — not closed. */
export function isRunningLikeTrade(trade) {
  const type = getTradeType(trade);
  return (
    type === "running" ||
    type === "hedge_hold" ||
    type === "assigned" ||
    type === "assign" ||
    type === "back_close"
  );
}

export function getTradePl(trade) {
  const pl = parseFloat(trade?.pl_after_comm ?? trade?.Pl_after_comm);
  return Number.isNaN(pl) ? 0 : pl;
}

export function tradeClientId(trade) {
  try {
    const n = parseInt(trade?.client_id ?? trade?.clientId ?? 0, 10);
    return Number.isFinite(n) ? n : 0;
  } catch (_) {
    return 0;
  }
}

const PLACEHOLDER_CLIENT_NAMES = new Set(["", "n/a", "na", "n.a.", "none", "null", "undefined", "-", "—"]);

export function tradeClientName(trade) {
  const raw = String(trade?.client_name || trade?.clientName || "").trim();
  const name = PLACEHOLDER_CLIENT_NAMES.has(raw.toLowerCase()) ? "" : raw;
  const id = tradeClientId(trade);
  if (name) return name;
  if (id > 0) return `Client ${id}`;
  return "House";
}

export function tradeVenue(trade) {
  const raw = String(trade?.exchange || trade?.Exchange || "binance").trim().toLowerCase();
  return raw === "delta" ? "delta" : "binance";
}

export function isExchangeSyncTrade(trade) {
  if (!trade) return false;
  const ex = trade.exist_in_exchange;
  if (ex === true || ex === "true" || ex === 1 || ex === "1") return true;
  if (typeof ex === "string" && parseFloat(ex) > 0) return true;
  return String(trade?.signalfrom || trade?.signalFrom || "").trim().toLowerCase() === "exchange_sync";
}

function clientDisplayNameLower(c) {
  return [c?.first_name, c?.last_name].filter(Boolean).join(" ").trim().toLowerCase();
}

/** Fill client_id / exchange on running rows so /api/open-position uses the right keys. */
export function enrichTradesForExchangeApi(trades, clients) {
  if (!Array.isArray(trades) || !trades.length) return trades;
  const byName = new Map();
  for (const c of clients || []) {
    const key = clientDisplayNameLower(c);
    if (key) byName.set(key, c);
  }
  if (!byName.size) return trades;

  return trades.map((t) => {
    if (!isExchangeSyncTrade(t) && String(t?.type || "") !== "running" && String(t?.type || "") !== "hedge_hold") {
      return t;
    }
    const out = { ...t };
    const nameKey = String(out.client_name || out.clientName || "").trim().toLowerCase();
    const client = nameKey ? byName.get(nameKey) : null;
    if (tradeClientId(out) <= 0 && client?.id != null) {
      out.client_id = client.id;
    }
    const accounts = Array.isArray(client?.accounts) ? client.accounts.filter((a) => a?.is_active !== false) : [];
    const venue = tradeVenue(out);
    const hasVenue = String(out.exchange || out.Exchange || "").trim();
    if (!hasVenue && accounts.length === 1) {
      const ex = String(accounts[0].exchange || "").toLowerCase();
      if (ex === "delta" || ex === "binance") out.exchange = ex;
    } else if (!hasVenue && accounts.length > 1) {
      const delta = accounts.find((a) => String(a.exchange || "").toLowerCase() === "delta");
      const binance = accounts.find((a) => String(a.exchange || "").toLowerCase() === "binance");
      if (delta && !binance) out.exchange = "delta";
      else if (binance && !delta) out.exchange = "binance";
    } else if (venue === "binance" && accounts.length && accounts.every((a) => String(a.exchange || "").toLowerCase() === "delta")) {
      out.exchange = "delta";
    }
    return out;
  });
}

function positionAction(p) {
  const amt = parseFloat(p?.positionAmt ?? p?.size ?? 0);
  let side = String(p?.positionSide || "").toUpperCase();
  if (!side || side === "BOTH") {
    side = Number.isFinite(amt) && amt < 0 ? "SHORT" : "LONG";
  }
  if (side === "LONG" || side === "BUY") return "BUY";
  return "SELL";
}

function positionPl(p) {
  const n = parseFloat(p?.unRealizedProfit ?? p?.unrealized_pnl ?? p?.unrealizedPnl ?? p?.unrealized_cash_pnl);
  return Number.isFinite(n) ? n : null;
}

/** Match open exchange leg to a running trade (client + venue + symbol + side). */
export function matchExchangePosition(trade, positions) {
  if (!trade || !Array.isArray(positions) || !positions.length) return null;
  const type = String(trade?.type || "");
  if (type !== "running" && type !== "hedge_hold") return null;
  const sym =
    getRobustSymbolOptional(trade?.pair || trade?.symbol) ||
    String(trade?.pair || trade?.symbol || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  const action = String(trade?.action || "").toUpperCase();
  if (!sym || (action !== "BUY" && action !== "SELL")) return null;
  const venue = tradeVenue(trade);
  const cid = tradeClientId(trade);

  const legs = [];
  for (const p of positions) {
    const pSym =
      getRobustSymbolOptional(p?.symbol) ||
      String(p?.symbol || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
    if (pSym !== sym) continue;
    if (positionAction(p) !== action) continue;
    const pVenue = String(p?.exchange || "binance").trim().toLowerCase() === "delta" ? "delta" : "binance";
    const pCid = Number.isFinite(parseInt(p?.client_id, 10)) ? parseInt(p.client_id, 10) : 0;
    legs.push({ pos: p, venue: pVenue, cid: pCid });
  }
  if (!legs.length) return null;
  const exact = legs.filter((l) => l.cid === cid && l.venue === venue);
  const house = legs.filter((l) => l.cid === 0 && l.venue === venue);
  const venueOnly = legs.filter((l) => l.venue === venue);
  return (exact[0] || house[0] || venueOnly[0] || legs[0])?.pos ?? null;
}

export function positionUnrealizedPl(p) {
  return positionPl(p);
}

export function isDeltaPosition(p) {
  if (!p) return false;
  const ex = String(p.exchange || "").trim().toLowerCase();
  return ex === "delta" || p.product_id != null || p.product_symbol != null;
}

/** Delta: contracts on the book (used for close qty). Binance: token/contracts as returned. */
export function positionContracts(p) {
  const n = Math.abs(parseFloat(p?.positionAmt ?? p?.size ?? 0));
  return Number.isFinite(n) ? n : 0;
}

/**
 * Token-equivalent size for P/L (Binance qty, or Delta contracts × contract_value).
 * Prefer notional ÷ mark when Delta notional is present (matches unrealizedPnl from the exchange).
 */
export function positionEffectiveQty(p) {
  if (!p) return 0;
  const amt = positionContracts(p);
  if (!(amt > 0)) return 0;
  if (!isDeltaPosition(p)) return amt;
  const notional = parseFloat(p.notional);
  const mark = parseFloat(p.markPrice ?? p.mark_price);
  if (Number.isFinite(notional) && notional > 0 && Number.isFinite(mark) && mark > 0) {
    return notional / mark;
  }
  const cv = parseFloat(p.contract_value ?? p.contractValue);
  if (Number.isFinite(cv) && cv > 0) return amt * cv;
  const entry = parseFloat(p.entryPrice ?? p.entry_price);
  const upl = parseFloat(p.unRealizedProfit ?? p.unrealized_pnl);
  if (Number.isFinite(entry) && Number.isFinite(mark) && Number.isFinite(upl)) {
    const diff = mark - entry;
    if (Math.abs(diff) > 1e-12) {
      const implied = Math.abs(upl / diff);
      if (Number.isFinite(implied) && implied > amt * 1.5) return implied;
    }
  }
  return amt;
}

/** Estimated net P/L at exit price (front-end; uses venue-typical fee rate). */
export function estimatePlAtPrice(p, targetPrice, exchangeHint) {
  const ep = parseFloat(p?.entryPrice ?? p?.entry_price);
  const tp = parseFloat(targetPrice);
  const qty = positionEffectiveQty(p);
  if (!(Number.isFinite(ep) && ep > 0 && Number.isFinite(tp) && tp > 0 && qty > 0)) return null;
  const side = String(p?.positionSide || "").toUpperCase();
  const isLong = side !== "SHORT";
  const gross = isLong ? (tp - ep) * qty : (ep - tp) * qty;
  const ex = String(exchangeHint || p?.exchange || "binance").toLowerCase();
  const feeRate = ex === "delta" ? 0.0005 : 0.0015;
  const commission = (ep * qty + tp * qty) * feeRate;
  return gross - commission;
}

/** Approximate position size in USDT (notional or qty × entry/mark). */
export function positionNotionalUsd(p) {
  if (!p) return null;
  const notional = parseFloat(p.notional);
  if (Number.isFinite(notional) && notional > 0) return notional;
  const qty = positionEffectiveQty(p);
  if (!(qty > 0)) return null;
  const entry = parseFloat(p.entryPrice ?? p.entry_price);
  if (Number.isFinite(entry) && entry > 0) return entry * qty;
  const mark = parseFloat(p.markPrice ?? p.mark_price);
  if (Number.isFinite(mark) && mark > 0) return mark * qty;
  return null;
}

/** Overlay live PL, investment, and qty from exchange legs onto running trades. */
export function applyLivePlFromPositions(trades, positions) {
  if (!Array.isArray(trades) || !trades.length || !Array.isArray(positions) || !positions.length) {
    return trades;
  }
  return trades.map((t) => {
    const pos = matchExchangePosition(t, positions);
    if (!pos) return t;
    const pl = positionPl(pos);
    const invest = positionNotionalUsd(pos);
    const amt = parseFloat(pos.positionAmt ?? pos.size ?? 0);
    const qty = Number.isFinite(amt) ? Math.abs(amt) : null;
    const action = String(t?.action || "").toUpperCase();
    const out = { ...t };
    if (pl != null) {
      out.pl_after_comm = pl;
      out.Pl_after_comm = pl;
    }
    if (invest != null) {
      out.investment = invest;
    }
    if (qty != null && qty > 0) {
      if (action === "BUY") out.buy_qty = qty;
      if (action === "SELL") out.sell_qty = qty;
    }
    return out;
  });
}

export function pythonAccountQuery(trade) {
  const params = new URLSearchParams();
  const cid = tradeClientId(trade);
  const venue = tradeVenue(trade);
  if (cid > 0) params.set("client_id", String(cid));
  if (venue) params.set("exchange", venue);
  const q = params.toString();
  return q ? `&${q}` : "";
}

export function overlayPositionKey(trade, symbol) {
  return `${tradeClientId(trade)}|${tradeVenue(trade)}|${symbol || ""}`;
}

/** Closed in loss (all venues): closed type and P/L below zero. */
export function isHedgeClosedTrade(trade) {
  return isClosedTradeType(trade) && getTradePl(trade) < 0;
}

/** Direct closed: any closed trade not in minus (profit or breakeven). */
export function isDirectClosedTrade(trade) {
  return isClosedTradeType(trade) && getTradePl(trade) >= 0;
}

export function getTradeCloseMoment(trade) {
  const raw =
    trade?.operator_close_time ??
    trade?.Operator_close_time ??
    trade?.close_time ??
    trade?.Close_time ??
    trade?.created_at ??
    trade?.updated_at;
  if (!raw) return null;
  const m = moment(raw);
  return m.isValid() ? m : null;
}

/** Active single-day filter from Set Date or From/To on the same calendar day. */
export function resolveActiveViewDay(viewDay, fromDate, toDate, dayViewActive = false) {
  if (dayViewActive) {
    if (viewDay && moment(viewDay).isValid()) return moment(viewDay).startOf("day");
    if (fromDate && moment(fromDate).isValid()) return moment(fromDate).startOf("day");
    return null;
  }
  if (viewDay && moment(viewDay).isValid()) {
    return moment(viewDay).startOf("day");
  }
  if (fromDate && toDate && moment(fromDate).isValid() && moment(toDate).isValid()) {
    const from = moment(fromDate).startOf("day");
    const to = moment(toDate).startOf("day");
    if (from.isSame(to, "day")) return from;
  }
  return null;
}

export function isViewDayToday(viewDay) {
  if (!viewDay || !moment(viewDay).isValid()) return false;
  return moment(viewDay).startOf("day").isSame(moment(), "day");
}

/**
 * Single-day view:
 * - Past days: ONLY trades closed on that day (by close timestamp).
 * - Today: all running-like + closed today.
 */
export function matchesSingleDayView(trade, viewDay) {
  if (!viewDay || !moment(viewDay).isValid()) return true;

  const dayStart = moment(viewDay).startOf("day");
  const dayEnd = moment(viewDay).endOf("day");
  const isToday = dayStart.isSame(moment(), "day");

  // Past days: nothing open/running — closed-on-that-day only
  if (!isToday) {
    if (!isClosedTradeType(trade)) return false;
    const closeTime = getTradeCloseMoment(trade);
    if (!closeTime) return false;
    return closeTime.isBetween(dayStart, dayEnd, null, "[]");
  }

  // Today: show all active/running trades
  if (isRunningLikeTrade(trade)) return true;

  if (isClosedTradeType(trade)) {
    const closeTime = getTradeCloseMoment(trade);
    if (!closeTime) return false;
    return closeTime.isBetween(dayStart, dayEnd, null, "[]");
  }

  const startRaw = trade?.candel_time ?? trade?.candle_time ?? trade?.Candle_time;
  if (!startRaw) return false;
  const start = moment(startRaw);
  if (!start.isValid()) return false;
  return start.isBetween(dayStart, dayEnd, null, "[]");
}
