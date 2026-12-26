// Oversold-bounce mean reversion for the Solana 1H bar replay (hello, batch, orders, bar).
//
// Idea, deliberately different from a breakout or a momentum rotation: hourly crypto
// bars over-react. When an asset closes far below its fast EMA relative to its own
// recent hourly volatility (a z-score of the deviation), the next hours tend to snap
// part of that deviation back -- provided the slow trend has not collapsed and the
// whole basket is not capitulating at once. So this bot only buys stretched dips,
// ranks them by how stretched they are in volatility units, holds at most three at
// 25% each, and leaves as soon as the stretch normalises, a target or stop is hit,
// or the bounce has had long enough to happen.
//
// Cold start matters: the final window is 72 hourly bars with no warm-up, so every
// indicator here is built from the bars seen so far and works from bar ~9 onward.
// A pace guard watches the fill count against the 8-trade guardrail: if the bot is
// behind pace at bar 36/48/60 it progressively relaxes the entry stretch and the
// trend/breadth filters, because ranking below every compliant entry for want of
// trades is far worse than one mediocre dip buy. In a falling tape that forced
// dip-buying is also exactly the bounce exposure the strategy wants anyway.
//
// Deterministic: no clock, no environment, no randomness; orders decided on a bar
// fill at the next bar's open under the harness fee/slippage/impact model.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- strategy constants (tuned on the dev window, kept round to avoid overfit) ---
const EMA_FAST = 12;          // deviation is measured against this EMA of closes
const EMA_SLOW = 48;          // slow trend filter / breadth reference
const SIGMA_WINDOW = 24;      // hourly log returns used for the volatility estimate
const SIGMA_MIN = 8;          // minimum returns before any z-score is trusted
const Z_ENTER = -1.6;         // buy only when deviation <= Z_ENTER * 2 * sigma
const Z_EXIT = -0.2;          // sell once the stretch has mostly normalised (let the snap-back run a touch longer than -0.3)
const TOP_K = 3;              // at most three concurrent bounce positions
const CAP_FRAC = 0.25;        // 25% of equity per position (the harness weight cap)
const TARGET = 0.025;         // take profit at +2.5% on cost
const STOP = -0.025;          // cut at -2.5% on cost
const TIME_STOP = 16;         // bars; a bounce that has not happened by then is dead
const COOLDOWN = 2;           // bars to wait after selling a symbol before re-buying
const BREADTH_MAX = 4;        // if 5+ of 7 sit >3% under slow EMA: capitulation, cash
const TREND_BAND = 0.97;      // close must be above 97% of slow EMA to buy normally
const SLIPPAGE_BPS = 400;     // generous bound: next-open gap + impact on a dip fill
const MIN_TRADE_FRAC = 0.005; // never place a dust order below 0.5% of equity

interface SymState {
  closes: number[];      // raw close integers as floats (ratios only, scale cancels)
  returns: number[];     // hourly log returns of closes
  emaFast: number;
  emaSlow: number;
  lastSellBar: number;
  entryBar: number;      // bar the current position was first seen, -1 when flat
}

const book = new Map<string, SymState>();
let fillsSeen = 0;

function symState(symbol: string): SymState {
  let s = book.get(symbol);
  if (s === undefined) {
    s = { closes: [], returns: [], emaFast: 0, emaSlow: 0, lastSellBar: -99, entryBar: -1 };
    book.set(symbol, s);
  }
  return s;
}

// Volatility-normalised stretch: (close / EMA_fast - 1) in units of 2 sigma, where
// sigma is the stdev of recent hourly log returns. The factor 2 is the typical
// stdev of the deviation itself relative to one-bar sigma for a 12-bar EMA, so a
// z of -1.6 means roughly a 1.6-sigma dislocation of price from its fast mean.
function zScore(s: SymState): number | null {
  const r = s.returns.slice(-SIGMA_WINDOW);
  if (r.length < SIGMA_MIN || s.emaFast <= 0) return null;
  const mean = r.reduce((a, b) => a + b, 0) / r.length;
  const variance = r.reduce((a, b) => a + (b - mean) * (b - mean), 0) / r.length;
  const sigma = Math.sqrt(variance);
  if (!(sigma > 0)) return null;
  const deviation = s.closes[s.closes.length - 1]! / s.emaFast - 1;
  return deviation / (sigma * 2);
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = state.seq;
  for (const f of batch.fills) if (f.status === 'filled') fillsSeen++;

  // Fold this bar's closes into the indicators.
  for (const b of batch.bars) {
    const s = symState(b.symbol);
    const close = Number(BigInt(b.c));
    if (s.closes.length > 0) s.returns.push(Math.log(close / s.closes[s.closes.length - 1]!));
    s.closes.push(close);
    const aFast = 2 / (EMA_FAST + 1);
    const aSlow = 2 / (EMA_SLOW + 1);
    s.emaFast = s.emaFast === 0 ? close : s.emaFast + aFast * (close - s.emaFast);
    s.emaSlow = s.emaSlow === 0 ? close : s.emaSlow + aSlow * (close - s.emaSlow);
  }
  // Track when each open position first appeared (its fill bar, for the time stop).
  for (const symbol of book.keys()) {
    const s = symState(symbol);
    if (state.positions.has(symbol)) {
      if (s.entryBar < 0) s.entryBar = bar;
    } else {
      s.entryBar = -1;
    }
  }

  const orders: OrderInput[] = [];
  const equity = Number(state.equity);

  // --- exits first: normalisation, target, stop, or time ---
  let selling = 0;
  for (const [symbol, pos] of state.positions) {
    const s = symState(symbol);
    const value = Number(state.value(symbol, pos.qty));
    const cost = Number(pos.cost);
    const pnl = cost > 0 ? value / cost - 1 : 0;
    const held = s.entryBar >= 0 ? bar - s.entryBar : 0;
    const z = zScore(s);
    const normalised = z !== null && z >= Z_EXIT && held >= 2;
    if (pnl <= STOP || pnl >= TARGET || held >= TIME_STOP || normalised) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      s.lastSellBar = bar;
      selling++;
    }
  }

  // --- breadth: how much of the basket is in a broken slow trend ---
  let belowTrend = 0;
  let seen = 0;
  for (const s of book.values()) {
    if (s.closes.length === 0) continue;
    seen++;
    if (s.closes[s.closes.length - 1]! < s.emaSlow * TREND_BAND) belowTrend++;
  }

  // --- pace guard: stay compliant with the 8-trade minimum on a 72-bar window ---
  let threshold = Z_ENTER;
  let paceOverride = false;
  const expectedFills = (8 * bar) / 72;
  if (fillsSeen < expectedFills - 2) threshold = Z_ENTER + 0.7;
  if (bar >= 36 && fillsSeen < 4) { threshold = Math.max(threshold, -0.8); paceOverride = true; }
  if (bar >= 48 && fillsSeen < 6) { threshold = Math.max(threshold, -0.5); paceOverride = true; }
  if (bar >= 60 && fillsSeen + state.positions.size < 8) { threshold = 0.5; paceOverride = true; }

  // Capitulation guard: most of the basket far below its slow EMA means catching
  // knives; sit in cash unless the pace guard forces a trade for compliance.
  if (seen > 0 && belowTrend > BREADTH_MAX && !paceOverride) return orders;

  // --- entries: most stretched first, volatility-normalised ---
  const candidates: { symbol: string; z: number }[] = [];
  for (const [symbol, s] of book) {
    if (state.positions.has(symbol)) continue;
    if (bar - s.lastSellBar <= COOLDOWN) continue;
    if (!paceOverride && s.closes[s.closes.length - 1]! < s.emaSlow * TREND_BAND) continue;
    const z = zScore(s);
    if (z === null || z > threshold) continue;
    candidates.push({ symbol, z });
  }
  candidates.sort((a, b) => a.z - b.z || (a.symbol < b.symbol ? -1 : 1));

  const room = TOP_K - state.positions.size + selling;
  let budget = Number(state.cash) * 0.98; // sells in this reply do not fund buys
  for (const cand of candidates.slice(0, Math.max(0, room))) {
    const roomBps = Number(state.weightRoom(cand.symbol));
    const notional = Math.min(CAP_FRAC * equity, roomBps, budget);
    if (notional < MIN_TRADE_FRAC * equity) continue;
    const amount = BigInt(Math.floor(notional));
    orders.push({ side: 'buy', symbol: cand.symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS });
    budget -= notional;
  }
  return orders;
}

await runBars({ onBatch });
