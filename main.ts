// Solana 1H Bar Paper Sprint entry: breadth-tiered, volatility-scaled momentum.
//
// The final window is only 72 hourly bars and the prize needs beating an
// always-invested equal-weight buy-and-hold, so the edge sought here is
// asymmetric exposure rather than clever stock picking: be close to fully
// invested only when most of the universe is drifting up together, and let
// cash absorb the tape when the median name is falling. Within whatever
// exposure the regime allows, capital concentrates in the four names with
// the best volatility-adjusted drift over 4h/9h/18h horizons.
//
// Deterministic: no clock, no randomness, no network. Orders decided on a
// bar fill at the next bar's open; sells never fund same-reply buys, so a
// rebalance that sells defers its buys to the following bar.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const TOEHOLD = 0.42; // gross exposure bought on the first tradable bar
const REBALANCE_EVERY = 8; // bars between scheduled rebalances
const HOLD_N = 4; // names held at target
const WEIGHT_CAP = 0.235; // per-name cap, safely under the 25% harness cap
const BAND = 0.045; // hysteresis: ignore weight gaps under 4.5% of equity
const MAX_SLIPPAGE_BPS = 1000; // wide enough for memecoin pool impact, bounded vs stale closes
const RISE_LIMIT = 0.25; // exposure may rise at most this much per rebalance

const closes = new Map<string, number[]>();
const peakClose = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let firstTradable = -1;
let nextRebalance = -1;
let prevExposure = TOEHOLD;
let peakEquity = 0;
let filledTrades = 0;
let pendingTargets: Map<string, number> | null = null;
let crashCapUntil = -1;

function logReturn(symbol: string, bars: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length <= bars) return null;
  const now = h[h.length - 1]!;
  const then = h[h.length - 1 - bars]!;
  if (!(now > 0) || !(then > 0)) return null;
  return Math.log(now / then);
}

/** Hourly volatility from the last up-to-24 one-bar log returns, floored. */
function hourlyVol(symbol: string): number {
  const h = closes.get(symbol) ?? [];
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 24); i < h.length; i++) {
    if (h[i]! > 0 && h[i - 1]! > 0) rets.push(Math.log(h[i]! / h[i - 1]!));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Volatility-adjusted drift: shorter horizons count more, per sqrt(time). */
function score(symbol: string): number {
  const vol = hourlyVol(symbol);
  let weighted = 0;
  let weightSum = 0;
  for (const [bars, weight] of [[4, 0.5], [9, 0.3], [18, 0.2]] as const) {
    const r = logReturn(symbol, bars);
    if (r === null) continue;
    weighted += weight * (r / Math.sqrt(bars));
    weightSum += weight;
  }
  if (weightSum === 0) return 0;
  return weighted / weightSum / vol;
}

/**
 * Gross exposure from universe breadth and the median 12h drift, in discrete
 * tiers. Falls apply at once; rises are throttled so one green bar inside a
 * sell-off cannot flip the book back to full risk.
 */
function regimeExposure(state: BarsState): number {
  const drifts: number[] = [];
  for (const { symbol } of state.hello.symbols) {
    const r = logReturn(symbol, 12);
    if (r !== null) drifts.push(r);
  }
  if (drifts.length === 0) return TOEHOLD;
  const med = median(drifts);
  const breadth = drifts.filter((r) => r > 0).length / drifts.length;
  let exposure: number;
  if (med >= 0.015 && breadth >= 0.7) exposure = 0.95;
  else if (med >= 0.005 && breadth >= 0.55) exposure = 0.82;
  else if (med >= -0.005) exposure = 0.62;
  else if (med >= -0.015) exposure = 0.42;
  else exposure = 0.22;
  exposure = Math.min(exposure, 0.25 + 0.75 * breadth);
  if (state.seq <= crashCapUntil) exposure = Math.min(exposure, 0.45);
  const equity = Number(state.equity);
  if (peakEquity > 0 && equity < 0.92 * peakEquity) exposure = Math.min(exposure, 0.35);
  exposure = Math.min(exposure, prevExposure + RISE_LIMIT);
  prevExposure = exposure;
  return exposure;
}

/** Target weights (fraction of equity) for the top HOLD_N names. */
function computeTargets(state: BarsState): Map<string, number> {
  const exposure = regimeExposure(state);
  const ranked = state.hello.symbols
    .map(({ symbol }) => symbol)
    .filter((s) => state.close(s) !== null && state.seq > (cooldownUntil.get(s) ?? -1))
    .map((symbol) => ({ symbol, s: score(symbol), vol: hourlyVol(symbol) }))
    .sort((a, b) => b.s - a.s || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, HOLD_N);
  const targets = new Map<string, number>();
  if (ranked.length === 0) return targets;
  // Tilt toward stronger, calmer names, then cap-and-redistribute.
  const raw = ranked.map((x) => (0.65 + Math.min(Math.max(x.s, 0), 1.5)) / Math.sqrt(x.vol));
  let weights = raw.map((r) => (exposure * r) / raw.reduce((a, b) => a + b, 0));
  for (let pass = 0; pass < 3; pass++) {
    const excess = weights.reduce((a, w) => a + Math.max(0, w - WEIGHT_CAP), 0);
    if (excess <= 0) break;
    const room = weights.reduce((a, w) => a + Math.max(0, WEIGHT_CAP - w), 0);
    weights = weights.map((w) =>
      w > WEIGHT_CAP ? WEIGHT_CAP : w + (room > 0 ? (excess * (WEIGHT_CAP - w)) / room : 0),
    );
  }
  ranked.forEach((x, i) => targets.set(x.symbol, weights[i]!));
  return targets;
}

function currentWeights(state: BarsState): Map<string, number> {
  const equity = Number(state.equity);
  const weights = new Map<string, number>();
  if (equity <= 0) return weights;
  for (const [symbol, pos] of state.positions) {
    weights.set(symbol, Number(state.value(symbol, pos.qty)) / equity);
  }
  return weights;
}

function band(state: BarsState): number {
  // Late in the window with too few fills, trade on smaller gaps so the
  // 8-trade minimum is never in doubt.
  return filledTrades < 8 && state.seq - firstTradable >= 40 ? 0.02 : BAND;
}

/** Sell orders moving current weights down toward targets; empty if none. */
function sellOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const weights = currentWeights(state);
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    const cur = weights.get(symbol) ?? 0;
    const want = targets.get(symbol) ?? 0;
    if (cur - want <= band(state)) continue;
    const fraction = want <= 0.01 ? 1 : Math.min(1, (cur - want) / cur);
    const qty = (pos.qty * BigInt(Math.round(fraction * 1_000_000))) / 1_000_000n;
    if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

/** Buy orders moving current weights up toward targets, cash permitting. */
function buyOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const weights = currentWeights(state);
  const equity = Number(state.equity);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const wanted: { symbol: string; amount: bigint }[] = [];
  for (const [symbol, want] of targets) {
    const gap = want - (weights.get(symbol) ?? 0);
    if (gap <= band(state)) continue;
    let amount = BigInt(Math.round(gap * equity));
    const room = (state.weightRoom(symbol) * 99n) / 100n;
    if (amount > room) amount = room;
    if (amount >= minNotional) wanted.push({ symbol, amount });
  }
  const total = wanted.reduce((a, w) => a + w.amount, 0n);
  const spendable = (state.cash * 995n) / 1000n;
  return wanted
    .map((w) => ({
      side: 'buy' as const,
      symbol: w.symbol,
      notional_quote_units: total > spendable && total > 0n ? (w.amount * spendable) / total : w.amount,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    }))
    .filter((o) => o.notional_quote_units >= minNotional);
}

/**
 * Every-bar guards, checked before any scheduled rebalance: a broad 6h drop
 * trims gross exposure to 38% (weakest names first), and a position 14%
 * below its peak close while well underwater is cut entirely and benched.
 */
function guardOrders(state: BarsState): OrderInput[] | null {
  const orders: OrderInput[] = [];
  const weights = currentWeights(state);
  for (const [symbol, pos] of state.positions) {
    const h = closes.get(symbol) ?? [];
    const last = h[h.length - 1];
    const peak = peakClose.get(symbol);
    if (last === undefined || peak === undefined) continue;
    const value = Number(state.value(symbol, pos.qty));
    if (last < 0.86 * peak && value < 0.92 * Number(pos.cost)) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cooldownUntil.set(symbol, state.seq + 16);
      peakClose.delete(symbol);
    }
  }
  if (orders.length > 0) return orders;

  const drifts6: number[] = [];
  for (const { symbol } of state.hello.symbols) {
    const r = logReturn(symbol, 6);
    if (r !== null) drifts6.push(r);
  }
  const gross = [...weights.values()].reduce((a, b) => a + b, 0);
  if (drifts6.length > 0 && median(drifts6) < -0.025 && gross > 0.38) {
    crashCapUntil = state.seq + 12;
    prevExposure = Math.min(prevExposure, 0.38);
    let excess = gross - 0.38;
    const weakestFirst = [...state.positions.keys()].sort(
      (a, b) => (logReturn(a, 6) ?? 0) - (logReturn(b, 6) ?? 0),
    );
    for (const symbol of weakestFirst) {
      if (excess <= 0.01) break;
      const pos = state.positions.get(symbol)!;
      const cur = weights.get(symbol) ?? 0;
      const fraction = Math.min(1, excess / cur);
      const qty = (pos.qty * BigInt(Math.round(fraction * 1_000_000))) / 1_000_000n;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      excess -= cur * fraction;
    }
    if (orders.length > 0) return orders;
  }
  return null;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      const h = closes.get(symbol) ?? [];
      h.push(close === null ? (h[h.length - 1] ?? 0) : Number(close));
      closes.set(symbol, h);
      if (state.positions.has(symbol) && close !== null) {
        peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? 0, Number(close)));
      } else if (!state.positions.has(symbol)) {
        peakClose.delete(symbol);
      }
    }
    filledTrades += batch.fills.filter((f) => f.status === 'filled').length;
    peakEquity = Math.max(peakEquity, Number(state.equity));
    if (state.warmingUp) return [];

    if (firstTradable < 0) {
      firstTradable = state.seq;
      if (state.warmupBars >= 18) {
        // Enough history to rank immediately; skip the blind toe-hold.
        nextRebalance = state.seq + REBALANCE_EVERY;
        const targets = computeTargets(state);
        const sells = sellOrders(state, targets);
        if (sells.length > 0) {
          pendingTargets = targets;
          return sells;
        }
        return buyOrders(state, targets);
      }
      nextRebalance = state.seq + REBALANCE_EVERY;
      const symbols = state.hello.symbols.map(({ symbol }) => symbol).filter((s) => state.close(s) !== null);
      if (symbols.length === 0) return [];
      const each = BigInt(Math.round((TOEHOLD / symbols.length) * Number(state.equity)));
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      return symbols
        .filter(() => each >= minNotional)
        .map((symbol) => ({
          side: 'buy' as const,
          symbol,
          notional_quote_units: each,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        }));
    }

    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      return buyOrders(state, targets);
    }

    const guard = guardOrders(state);
    if (guard !== null) return guard;

    if (state.seq < nextRebalance) return [];
    nextRebalance = state.seq + REBALANCE_EVERY;
    const targets = computeTargets(state);
    const sells = sellOrders(state, targets);
    if (sells.length > 0) {
      pendingTargets = targets;
      return sells;
    }
    return buyOrders(state, targets);
  },
});
