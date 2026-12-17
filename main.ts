// Hourly rotation for the Solana bars replay (paper only).
// Rank by trend strength net of realised volatility, hold the leaders
// that sit above a slow average, cut losers early, rebalance often.
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const EVERY = 8;
const SLOTS = 3;
const SLOT_BPS = 2200n;
const CUT = 0.96;
const SLIP = 300;

const closesBySymbol = new Map<string, number[]>();
let queued: string[] = [];

function slowAverage(series: number[], span: number): number {
  const weight = 2 / (span + 1);
  let acc = series[0] as number;
  for (let i = 1; i < series.length; i++) {
    acc += ((series[i] as number) - acc) * weight;
  }
  return acc;
}

function trendScore(series: number[]): number {
  const last = series[series.length - 1] as number;
  const back = (h: number) => last / (series[series.length - 1 - h] as number) - 1;
  const drift = 0.45 * back(4) + 0.35 * back(12) + 0.2 * back(24);
  const moves: number[] = [];
  for (let i = series.length - 24; i < series.length; i++) {
    moves.push(Math.log((series[i] as number) / (series[i - 1] as number)));
  }
  const avg = moves.reduce((sum, x) => sum + x, 0) / moves.length;
  const variance = moves.reduce((sum, x) => sum + (x - avg) * (x - avg), 0) / moves.length;
  return drift - 2.1 * Math.sqrt(variance);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const px = Number(bar.c) / 10 ** meta.price_scale;
      const series = closesBySymbol.get(bar.symbol) ?? [];
      series.push(px);
      closesBySymbol.set(bar.symbol, series);
    }
    if (state.warmingUp) return [];
    const out: OrderInput[] = [];

    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n) continue;
      if (Number(state.value(symbol, pos.qty)) < Number(pos.cost) * CUT) {
        out.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIP });
        queued = queued.filter((s) => s !== symbol);
      }
    }
    if (out.length > 0) return out;

    if (queued.length > 0) {
      const slotValue = (state.equity * SLOT_BPS) / 10000n;
      for (const symbol of queued) {
        const heldValue = state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
        let spend = slotValue > heldValue ? slotValue - heldValue : 0n;
        const room = state.weightRoom(symbol);
        if (spend > room) spend = room;
        if (spend > state.cash) spend = state.cash;
        if (spend >= 1000000n) {
          out.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIP });
        }
      }
      queued = [];
      return out;
    }

    if (state.seq % EVERY !== 0) return [];
    const leaders: Array<{ symbol: string; score: number }> = [];
    for (const [symbol, series] of closesBySymbol) {
      if (series.length < 25) continue;
      const score = trendScore(series);
      const latest = series[series.length - 1] as number;
      if (score > 0 && latest > slowAverage(series.slice(-40), 20)) {
        leaders.push({ symbol, score });
      }
    }
    leaders.sort((a, b) => b.score - a.score);
    const chosen = leaders.slice(0, SLOTS).map((entry) => entry.symbol);
    for (const [symbol, pos] of state.positions) {
      if (pos.qty > 0n && !chosen.includes(symbol)) {
        out.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIP });
      }
    }
    queued = chosen;
    return out;
  },
});
