// Tiny trend-ride bot: EMA(5)/EMA(13) crossover with a 12-bar momentum
// confirmation, a -8% stop and a +35% take-profit. Long only, paper money.
// Reads one batch of hourly bars per reply, answers with buy/sell orders.
// Deterministic: float64 math on closes only, no clock, no random, no network.

import { BPS, runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST = 5; const SLOW = 13; const MOM_BARS = 12;
const MOM_MIN = 0.005; // +0.5% over 12 bars to confirm an entry
const STOP_NUM = 92n; const STOP_DEN = 100n; // exit when worth 92% of cost
const TAKE_NUM = 135n; const TAKE_DEN = 100n; // exit when worth 135% of cost
const SLIP_BPS = 100;

interface Track { closes: number[]; fast: number | null; slow: number | null; prevDiff: number | null; down: boolean }
const tracks = new Map<string, Track>();

function ema(prev: number | null, close: number, span: number, seen: number[]): number {
  if (prev !== null) return prev + (2 / (span + 1)) * (close - prev);
  const n = seen.slice(-span);
  return n.reduce((a, x) => a + x, 0) / n.length;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const buy: string[] = [];
    for (const bar of batch.bars) {
      let t = tracks.get(bar.symbol);
      if (!t) { t = { closes: [], fast: null, slow: null, prevDiff: null, down: false }; tracks.set(bar.symbol, t); }
      const c = Number(bar.c);
      t.closes.push(c);
      const seen = t.closes.length;
      t.fast = seen >= FAST ? ema(t.fast, c, FAST, t.closes) : null;
      t.slow = seen >= SLOW ? ema(t.slow, c, SLOW, t.closes) : null;
      if (t.fast === null || t.slow === null) continue;
      const diff = t.fast - t.slow;
      if (t.prevDiff !== null && bar.v !== '0') {
        if (diff > 0 && t.prevDiff <= 0) {
          const old = t.closes[Math.max(0, seen - 1 - MOM_BARS)];
          if (seen > MOM_BARS && c / old - 1 > MOM_MIN) buy.push(bar.symbol);
        }
        if (diff < 0 && t.prevDiff >= 0) t.down = true;
      }
      if (diff >= 0) t.down = false;
      t.prevDiff = diff;
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const orders: (SellInput | BuyInput)[] = [];
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (!held) continue;
      const v = state.value(symbol, held.qty);
      const cost = held.cost;
      if (tracks.get(symbol)?.down || v * STOP_DEN <= cost * STOP_NUM || v * TAKE_DEN >= cost * TAKE_NUM)
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIP_BPS });
    }
    const slots = Math.min(state.hello.symbols.length, caps.max_open_positions);
    const stake = state.equity / BigInt(slots);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let cash = state.cash;
    let room = slots - state.positions.size;
    for (const symbol of buy) {
      if (state.positions.has(symbol) || room <= 0 || orders.length >= caps.max_orders_per_bar) continue;
      let slice = stake < byWeight ? stake : byWeight;
      if (cash < slice) slice = cash;
      if (slice < BigInt(fees.min_notional_quote_units)) break;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: SLIP_BPS });
      cash -= slice; room--;
    }
    return orders;
  },
});
