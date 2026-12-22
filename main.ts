// Hourly dip-and-trend bot for the seven-symbol bars-replay universe.
//
// The idea is deliberately plain. A sharp one-day fall that has stopped
// falling in the last hour is treated as a dip worth buying large. When
// almost the whole universe is green over the same day, strong names that
// are still rising over six hours get a smaller trend allocation. Every
// position carries its own exit rules from the moment the buy is decided,
// so a later fill never leaves the book without a plan. A tiny late probe
// exists only to keep the trade count honest if the market stayed quiet.
//
// Everything is deterministic: decisions come only from bars and account
// state handed to the callback.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

type Sleeve = 'dip' | 'trend' | 'probe';

interface Note {
  entry: number;
  peak: number;
  born: number;
  sleeve: Sleeve;
}

interface Returns {
  day: number;
  six: number;
  hour: number;
}

const MAX_SLOTS = 5;
const ONE_USDC = 1_000_000n;
const STOP_LOSS = -0.055;
const DIP_DAY_DROP = -0.05;
const DIP_HOUR_FLOOR = -0.003;
const TREND_DAY_GAIN = 0.07;
const TREND_MIN_BREADTH = 6;
const MAX_SLIPPAGE_BPS = 300;

const EXITS: Record<Sleeve, { takeProfit: number; arm: number; giveback: number; timeStop: number }> = {
  dip: { takeProfit: 0.09, arm: 0.04, giveback: 0.012, timeStop: 22 },
  probe: { takeProfit: 0.09, arm: 0.04, giveback: 0.012, timeStop: 22 },
  trend: { takeProfit: 0.15, arm: 0.06, giveback: 0.025, timeStop: 36 },
};

const closes = new Map<string, number[]>();
const notes = new Map<string, Note>();
const cooldownUntil = new Map<string, number>();
let ordersSent = 0;

function recordCloses(batch: Batch): void {
  // Append only the bars this batch actually carries; a symbol missing
  // from the batch keeps its older history untouched rather than
  // repeating a stale close.
  for (const bar of batch.bars) {
    const history = closes.get(bar.symbol) ?? [];
    history.push(Number(BigInt(bar.c)));
    closes.set(bar.symbol, history);
  }
}

function returnsFor(symbol: string): Returns | null {
  const history = closes.get(symbol);
  if (history === undefined || history.length < 25) return null;
  const last = history[history.length - 1]!;
  return {
    day: last / history[history.length - 25]! - 1,
    six: last / history[history.length - 7]! - 1,
    hour: last / history[history.length - 2]! - 1,
  };
}

function heldQty(state: BarsState, symbol: string): bigint {
  return state.positions.get(symbol)?.qty ?? 0n;
}

function isHeld(state: BarsState, symbol: string): boolean {
  return heldQty(state, symbol) > 0n;
}

await runBars({
  onBatch(state, batch) {
    recordCloses(batch);

    // Warm-up bars are for building history only.
    if (state.warmingUp) return [];

    const seq = state.seq;
    const symbols = [...state.symbols.keys()].sort();

    // A note whose position is gone and which is at least one bar old has
    // done its job. Younger notes belong to buys decided last bar whose
    // fill has only just been reported.
    for (const [symbol, note] of [...notes]) {
      if (!isHeld(state, symbol) && seq - note.born >= 1) notes.delete(symbol);
    }

    // Any held position without a note (however it arrived) is managed
    // with the dip exit rules from the current close.
    for (const symbol of symbols) {
      if (!isHeld(state, symbol) || notes.has(symbol)) continue;
      const close = state.close(symbol);
      if (close === null) continue;
      const price = Number(close);
      notes.set(symbol, { entry: price, peak: price, born: seq, sleeve: 'dip' });
    }

    // Track the best close seen while each position is held.
    for (const symbol of symbols) {
      const note = notes.get(symbol);
      if (note === undefined || !isHeld(state, symbol)) continue;
      const close = state.close(symbol);
      if (close === null) continue;
      const price = Number(close);
      if (price > note.peak) note.peak = price;
    }

    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // Exits first, in alphabetical order, whole position each time.
    for (const symbol of symbols) {
      const qty = heldQty(state, symbol);
      if (qty <= 0n) continue;
      if (state.value(symbol, qty) <= ONE_USDC) continue;
      const note = notes.get(symbol);
      const close = state.close(symbol);
      if (note === undefined || close === null) continue;
      const price = Number(close);
      const pnl = price / note.entry - 1;
      const peakPnl = note.peak / note.entry - 1;
      const age = seq - note.born;
      const rules = EXITS[note.sleeve];
      const shouldExit =
        pnl <= STOP_LOSS ||
        pnl >= rules.takeProfit ||
        (peakPnl >= rules.arm && price <= note.peak * (1 - rules.giveback)) ||
        age >= rules.timeStop ||
        (note.sleeve === 'probe' && age >= 3);
      if (!shouldExit) continue;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      selling.add(symbol);
      cooldownUntil.set(symbol, seq + 2);
    }

    const heldCount = symbols.filter((symbol) => isHeld(state, symbol)).length;
    let slots = MAX_SLOTS - (heldCount - selling.size);
    let plannedBuys = 0n;
    let buysThisBar = 0;
    const boughtThisBar = new Set<string>();

    const canBuy = (symbol: string): boolean => {
      if (isHeld(state, symbol)) return false;
      if (selling.has(symbol)) return false;
      if (notes.has(symbol)) return false;
      if (boughtThisBar.has(symbol)) return false;
      const until = cooldownUntil.get(symbol);
      if (until !== undefined && seq <= until) return false;
      return true;
    };

    const tryBuy = (symbol: string, weightPercent: bigint, sleeve: Sleeve): boolean => {
      if (slots <= 0 || !canBuy(symbol)) return false;
      const close = state.close(symbol);
      if (close === null) return false;
      const byWeight = (state.equity * weightPercent) / 100n;
      const capRoom = state.equity / 4n - state.value(symbol, heldQty(state, symbol));
      const cashRoom = state.cash - plannedBuys;
      // The binding limit wins: sleeve weight, the 25% symbol cap, or
      // the cash still unpromised on this bar.
      const notional = [byWeight, capRoom, cashRoom].reduce((a, b) => (b < a ? b : a));
      if (notional <= ONE_USDC) return false;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      const price = Number(close);
      notes.set(symbol, { entry: price, peak: price, born: seq, sleeve });
      boughtThisBar.add(symbol);
      plannedBuys += notional;
      buysThisBar += 1;
      slots -= 1;
      return true;
    };

    const allReturns = new Map<string, Returns>();
    for (const symbol of symbols) {
      const r = returnsFor(symbol);
      if (r !== null) allReturns.set(symbol, r);
    }
    const breadth = [...allReturns.values()].filter((r) => r.day > 0).length;

    // Dip sleeve first: down hard over a day, no longer falling this hour.
    const dipCandidates = symbols
      .filter((symbol) => {
        const r = allReturns.get(symbol);
        return r !== undefined && r.day <= DIP_DAY_DROP && r.hour >= DIP_HOUR_FLOOR;
      })
      .sort((a, b) => allReturns.get(a)!.day - allReturns.get(b)!.day);
    const dipSet = new Set(dipCandidates);
    for (const symbol of dipCandidates) {
      if (slots <= 0) break;
      tryBuy(symbol, 24n, 'dip');
    }

    // Trend sleeve only in a broadly green tape, and never for a name the
    // dip screen already claimed.
    if (breadth >= TREND_MIN_BREADTH) {
      const trendCandidates = symbols
        .filter((symbol) => {
          if (dipSet.has(symbol)) return false;
          const r = allReturns.get(symbol);
          return r !== undefined && r.day >= TREND_DAY_GAIN && r.six > 0;
        })
        .sort((a, b) => allReturns.get(b)!.day - allReturns.get(a)!.day);
      for (const symbol of trendCandidates) {
        if (slots <= 0) break;
        tryBuy(symbol, 17n, 'trend');
      }
    }

    // Late, quiet-market probe: if the projected order count (sent so
    // far, plus this bar, plus the sells still owed on open positions)
    // would fall short of nine, take one small position in the strongest
    // available name. Its own exit rules close it within three bars.
    const scoredBar = seq - state.warmupBars;
    const remainingPositions = heldCount - selling.size + buysThisBar;
    const projected = ordersSent + orders.length + remainingPositions;
    if (scoredBar >= 36 && projected < 9 && buysThisBar === 0 && allReturns.size > 0) {
      const ranked = symbols
        .filter((symbol) => allReturns.has(symbol) && canBuy(symbol))
        .sort((a, b) => allReturns.get(b)!.day - allReturns.get(a)!.day);
      for (const symbol of ranked) {
        if (tryBuy(symbol, 3n, 'probe')) break;
      }
    }

    ordersSent += orders.length;
    return orders;
  },
});
