// Solana hourly momentum rotation bot (bars-replay/v1).
// Every 12 bars: rank symbols by volatility-penalised 6/12/24h momentum,
// keep the top 3 that trade above their 24h EMA, target 25% of equity each.
// A 3% stop-loss on cost exits any position between rebalances.
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12;
const TOP_N = 3;
const TARGET_BPS = 2500n;
const STOP_LOSS = 0.97;
const SLIPPAGE_BPS = 300;

const history = new Map<string, number[]>();
let pendingBuys: string[] = [];

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

function score(closes: number[]): number {
  const n = closes.length;
  const ret = (h: number) => closes[n - 1]! / closes[n - 1 - h]! - 1;
  const hourly: number[] = [];
  for (let i = n - 24; i < n; i++) hourly.push(Math.log(closes[i]! / closes[i - 1]!));
  const mean = hourly.reduce((a, b) => a + b, 0) / hourly.length;
  const vol = Math.sqrt(hourly.reduce((a, b) => a + (b - mean) ** 2, 0) / hourly.length);
  const momentum = 0.5 * ret(6) + 0.3 * ret(12) + 0.2 * ret(24);
  return momentum - 2.0 * vol;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const sym = state.symbols.get(bar.symbol);
      if (!sym) continue;
      const price = Number(bar.c) / 10 ** sym.price_scale;
      const arr = history.get(bar.symbol) ?? [];
      arr.push(price);
      history.set(bar.symbol, arr);
    }
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];

    // Stop-loss first: exit anything down 3% from cost.
    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n) continue;
      const value = state.value(symbol, pos.qty);
      if (Number(value) < Number(pos.cost) * STOP_LOSS) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        pendingBuys = pendingBuys.filter((s) => s !== symbol);
      }
    }
    if (orders.length > 0) return orders;

    // Buys queued by the previous rebalance (sell proceeds land a bar later).
    if (pendingBuys.length > 0) {
      const target = (state.equity * TARGET_BPS) / 10000n;
      for (const symbol of pendingBuys) {
        const held = state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
        let want = target > held ? target - held : 0n;
        const room = state.weightRoom(symbol);
        if (want > room) want = room;
        if (want > state.cash) want = state.cash;
        if (want >= 1000000n) {
          orders.push({ side: 'buy', symbol, notional_quote_units: want, max_slippage_bps: SLIPPAGE_BPS });
        }
      }
      pendingBuys = [];
      return orders;
    }

    if (state.seq % REBALANCE_EVERY !== 0) return [];
    const ranked: { symbol: string; s: number }[] = [];
    for (const [symbol, closes] of history) {
      if (closes.length < 25) continue;
      const s = score(closes);
      if (s > 0 && closes[closes.length - 1]! > ema(closes.slice(-48), 24)) {
        ranked.push({ symbol, s });
      }
    }
    ranked.sort((a, b) => b.s - a.s);
    const keep = ranked.slice(0, TOP_N).map((r) => r.symbol);
    for (const [symbol, pos] of state.positions) {
      if (pos.qty > 0n && !keep.includes(symbol)) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      }
    }
    pendingBuys = keep;
    return orders;
  },
});
