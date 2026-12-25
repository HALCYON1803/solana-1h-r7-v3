// R7 Core-Sleeve Momentum — bars-replay/v1 paper bot.
//
// Structure (all decisions causal: only closed bars already delivered):
//   * Core sleeve: 50% of equity spread equally over the whole universe.
//     Its size scales with market breadth between a floor of 80% of the
//     core budget (core_floor = 0.80) and the full budget, so the book
//     always keeps a diversified base even when breadth is poor.
//   * Momentum sleeve: the other 50% goes equally to the top-3 symbols
//     by score, but only while score is positive AND the EMA12/48 trend
//     is up (sleeve_min = 0: no qualifying name, no sleeve, that capital
//     stays in cash; a momentum bounce inside a downtrend is a falling
//     knife, not a sleeve candidate). Sleeve gross also scales with the
//     average qualifying score, from 50% of budget on a weak signal to
//     the full budget when the average score reaches 3%, so a steady
//     grind up still gets most of the sleeve while a faint bounce in a
//     falling tape only gets half of it.
//   * Score blends 6h/12h/24h momentum with the EMA12 vs EMA48 trend.
//   * Per-symbol target is capped at 24% of equity (harness cap 25%,
//     1% buffer for the one-bar fill latency). A winner that drifts
//     above target is left to run up to the cap instead of being
//     trimmed back at every rebalance.
//   * Rebalance every 6 bars, ignoring deltas under 3% of equity
//     (fee + slippage is 15bp a side, so small churn only bleeds).
//   * Drawdown brake: while equity sits below 88% of its running peak,
//     every target weight is halved (gross x 0.5).
//   * Guardrail insurance: if fills are still scarce late in the run,
//     the min-delta shrinks so the book keeps rotating instead of
//     freezing below the minimum-trades bar.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const CORE_BUDGET = 0.5;
const CORE_FLOOR = 0.8;
const SLEEVE_BUDGET = 0.5;
const SLEEVE_TOP_N = 3;
const SLEEVE_FULL_SCORE = 0.03;
const SLEEVE_MIN_SCALE = 0.5;
const CAP_WEIGHT = 0.24;
const REBALANCE_EVERY = 6;
const MIN_DELTA = 0.03;
const EXIT_DELTA = 0.015;
const BRAKE_TRIGGER = 0.88;
const BRAKE_FACTOR = 0.5;
const MAX_SLIPPAGE_BPS = 300;
const MIN_NOTIONAL_FALLBACK = 1_000_000n;

interface SymbolTrack {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  score: number;
  trend: number;
}

const tracks = new Map<string, SymbolTrack>();
let peakEquity = 0;
let lastRebalanceSeq = -1_000_000;
let filledTrades = 0;
let batchesSeen = 0;

function emaStep(previous: number, price: number, period: number): number {
  const k = 2 / (period + 1);
  return previous + k * (price - previous);
}

function momentumOver(closes: number[], hours: number): number | null {
  if (closes.length <= hours) return null;
  const past = closes[closes.length - 1 - hours]!;
  const now = closes[closes.length - 1]!;
  if (!(past > 0) || !(now > 0)) return null;
  return now / past - 1;
}

function refreshScore(track: SymbolTrack): void {
  const legs: Array<[number, number]> = [
    [6, 0.45],
    [12, 0.35],
    [24, 0.2],
  ];
  let weighted = 0;
  let weightSum = 0;
  for (const [hours, weight] of legs) {
    const mom = momentumOver(track.closes, hours);
    if (mom === null) continue;
    weighted += weight * mom;
    weightSum += weight;
  }
  const momentum = weightSum > 0 ? weighted / weightSum : 0;
  track.trend = track.emaSlow > 0 ? track.emaFast / track.emaSlow - 1 : 0;
  track.score = momentum + 0.75 * track.trend;
}

function ingestBars(state: BarsState, bars: readonly { symbol: string; c: string }[]): void {
  for (const bar of bars) {
    const meta = state.symbols.get(bar.symbol);
    if (!meta) continue;
    const price = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
    if (!(price > 0) || !Number.isFinite(price)) continue;
    let track = tracks.get(bar.symbol);
    if (!track) {
      track = { closes: [], emaFast: price, emaSlow: price, score: 0, trend: 0 };
      tracks.set(bar.symbol, track);
    }
    track.closes.push(price);
    if (track.closes.length > 96) track.closes.shift();
    track.emaFast = emaStep(track.emaFast, price, 12);
    track.emaSlow = emaStep(track.emaSlow, price, 48);
    refreshScore(track);
  }
}

function targetWeights(state: BarsState, equity: number): Map<string, number> {
  const symbols = [...state.symbols.keys()].filter((s) => tracks.has(s));
  const targets = new Map<string, number>();
  if (symbols.length === 0 || !(equity > 0)) return targets;

  const healthy = symbols.filter((s) => {
    const t = tracks.get(s)!;
    return t.score > 0 && t.trend > 0;
  }).length;
  const breadth = healthy / symbols.length;
  const coreGross = CORE_BUDGET * (CORE_FLOOR + (1 - CORE_FLOOR) * breadth);
  const coreEach = coreGross / symbols.length;
  for (const symbol of symbols) targets.set(symbol, coreEach);

  const ranked = [...symbols].sort((a, b) => tracks.get(b)!.score - tracks.get(a)!.score);
  const sleeve = ranked
    .slice(0, SLEEVE_TOP_N)
    .filter((s) => tracks.get(s)!.score > 0 && tracks.get(s)!.trend > 0);
  if (sleeve.length > 0) {
    const avgScore = sleeve.reduce((sum, s) => sum + tracks.get(s)!.score, 0) / sleeve.length;
    const scale = Math.min(1, Math.max(SLEEVE_MIN_SCALE, avgScore / SLEEVE_FULL_SCORE));
    const sleeveEach = (SLEEVE_BUDGET * scale) / SLEEVE_TOP_N;
    for (const symbol of sleeve) {
      targets.set(symbol, Math.min(CAP_WEIGHT, (targets.get(symbol) ?? 0) + sleeveEach));
    }
  }

  if (peakEquity > 0 && equity < BRAKE_TRIGGER * peakEquity) {
    for (const [symbol, weight] of targets) targets.set(symbol, weight * BRAKE_FACTOR);
  }
  return targets;
}

function isSleeveWinner(symbol: string, targets: Map<string, number>): boolean {
  // A symbol whose target already carries sleeve money (well above the
  // plain core slice) is a current winner: let it run toward the cap.
  const coreSlice = CORE_BUDGET / Math.max(1, targets.size);
  return (targets.get(symbol) ?? 0) > coreSlice * 1.5;
}

function rebalanceOrders(state: BarsState): OrderInput[] {
  const equity = Number(state.equity);
  if (!(equity > 0)) return [];
  const targets = targetWeights(state, equity);
  if (targets.size === 0) return [];

  // Late-run guardrail insurance: never freeze below the trade minimum.
  const minDelta = batchesSeen >= 48 && filledTrades < 10 ? 0.01 : MIN_DELTA;
  const minNotional = (() => {
    try {
      return BigInt(state.hello.fees.min_notional_quote_units);
    } catch {
      return MIN_NOTIONAL_FALLBACK;
    }
  })();

  interface Planned {
    symbol: string;
    deltaValue: number; // quote units, +buy / -sell
    currentValue: number;
    qty: bigint;
  }
  const planned: Planned[] = [];

  for (const symbol of state.symbols.keys()) {
    const position = state.positions.get(symbol);
    const qty = position?.qty ?? 0n;
    const currentValue = Number(state.value(symbol, qty));
    const targetValue = (targets.get(symbol) ?? 0) * equity;
    const delta = targetValue - currentValue;
    const weightNow = currentValue / equity;

    if (delta < 0 && weightNow <= CAP_WEIGHT && isSleeveWinner(symbol, targets)) {
      continue; // winner let-run: above target but under the cap
    }
    const threshold = (targetValue === 0 ? EXIT_DELTA : minDelta) * equity;
    if (Math.abs(delta) < threshold) continue;
    if (delta > 0 && BigInt(Math.floor(delta)) < minNotional) continue;
    planned.push({ symbol, deltaValue: delta, currentValue, qty });
  }

  const orders: OrderInput[] = [];
  // Sells first so the reply reads as rotation, then buys sized to the
  // cash actually on hand (sell proceeds land a bar later).
  for (const plan of planned.filter((p) => p.deltaValue < 0)) {
    if (plan.qty <= 0n || plan.currentValue <= 0) continue;
    const fraction = Math.min(1, -plan.deltaValue / plan.currentValue);
    let sellQty = BigInt(Math.floor(Number(plan.qty) * fraction));
    if (sellQty > plan.qty) sellQty = plan.qty;
    if (sellQty <= 0n) continue;
    orders.push({ side: 'sell', symbol: plan.symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }

  let cashLeft = Number(state.cash) * 0.995;
  const buys = planned
    .filter((p) => p.deltaValue > 0)
    .sort((a, b) => b.deltaValue - a.deltaValue);
  for (const plan of buys) {
    if (cashLeft <= 0) break;
    const room = Number(state.weightRoom(plan.symbol));
    const notional = Math.floor(Math.min(plan.deltaValue, cashLeft, room > 0 ? room : plan.deltaValue));
    if (BigInt(notional) < minNotional) continue;
    cashLeft -= notional;
    orders.push({
      side: 'buy',
      symbol: plan.symbol,
      notional_quote_units: BigInt(notional),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }

  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    batchesSeen += 1;
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades += 1;
    }
    ingestBars(state, batch.bars);
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;

    if (state.warmingUp) return [];
    const historyReady = [...tracks.values()].some((t) => t.closes.length >= 7);
    if (!historyReady) return [];
    if (state.seq - lastRebalanceSeq < REBALANCE_EVERY) return [];
    lastRebalanceSeq = state.seq;
    return rebalanceOrders(state);
  },
});
