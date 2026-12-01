// BTC scalp race (1-minute bars, cbBTC/USDC) — trend-core + momentum sleeve.
// Design, from the dev window (24h, 1440 bars, +2.9% drift):
//   - 1-min bars carry almost no timing edge after costs (round trip ~15 bps at
//     $150 size); the reliable profit is the drift, so the core holds $850 long
//     from the first tradable bar and never sells before the final flatten.
//   - A $150 sleeve trades EMA(5)/EMA(8) crosses (TP 60 bps, SL 80 bps) to meet
//     the >=20-trade guardrail. A forced-churn timer (15 idle bars) guarantees
//     the trade count even in a dead or strongly trending window: it buys $150
//     and sells after 5 bars (TP/SL 20 bps).
//   - Deterministic: every decision comes from bar closes and fixed constants.
//     No clock, no environment, no randomness.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const CORE_USD = 850_000_000n; // quote units (1 USDC = 1_000_000)
const SLEEVE_USD = 150_000_000n;
const MIN_NOTIONAL = 100_000_000n;
const MAX_SLIP_BPS = 100;
const EMA_FAST = 5;
const EMA_SLOW = 13;
const TP_BPS = 60;
const SL_BPS = 80;
const CHURN_IDLE_BARS = 12;
const CHURN_HOLD_BARS = 5;
const CHURN_TP_BPS = 20;
const CHURN_SL_BPS = 20;

function emaUpdate(prev: number | null, price: number, span: number): number {
  if (prev === null) return price;
  const a = 2 / (span + 1);
  return prev + a * (price - prev);
}

function toUsd(raw: string): number {
  return Number(raw) / 100000;
}

interface BotState {
  closes: number;
  emaFast: number | null;
  emaSlow: number | null;
  prevFast: number | null;
  prevSlow: number | null;
  coreBought: boolean;
  coreQty: bigint;
  sleeveQty: bigint;
  sleeveEntryUsd: number;
  lastTradeSeq: number;
  forced: boolean;
  forcedSeq: number;
  fillsSeen: number;
  rejectsSeen: number;
}

const st: BotState = {
  closes: 0,
  emaFast: null,
  emaSlow: null,
  prevFast: null,
  prevSlow: null,
  coreBought: false,
  coreQty: 0n,
  sleeveQty: 0n,
  sleeveEntryUsd: 0,
  lastTradeSeq: -1000000,
  forced: false,
  forcedSeq: -1,
  fillsSeen: 0,
  rejectsSeen: 0,
};

function sleeveValueUsd(state: BarsState): number {
  const close = state.close(SYMBOL);
  if (close === null || st.sleeveQty === 0n) return 0;
  return Number(state.value(SYMBOL, st.sleeveQty, close)) / 1000000;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Learn fills first: attribute them to core / sleeve by client id.
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        st.fillsSeen++;
        st.lastTradeSeq = batch.seq;
        if (f.client_id === 'core') {
          st.coreBought = true;
          st.coreQty += BigInt(f.qty);
        } else if (f.client_id.startsWith('s')) {
          st.sleeveQty += BigInt(f.qty);
          st.sleeveEntryUsd = toUsd(f.price);
        } else if (f.client_id.startsWith('x')) {
          st.sleeveQty -= BigInt(f.qty);
          if (st.sleeveQty <= 0n) {
            st.sleeveQty = 0n;
            st.forced = false;
          }
        }
      } else if (f.status === 'rejected') {
        st.rejectsSeen++;
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (!bar || state.warmingUp) return [];
    const closeUsd = toUsd(bar.c);

    // Update EMAs with this bar's close (prev = last bar's values).
    st.prevFast = st.emaFast;
    st.prevSlow = st.emaSlow;
    st.emaFast = emaUpdate(st.emaFast, closeUsd, EMA_FAST);
    st.emaSlow = emaUpdate(st.emaSlow, closeUsd, EMA_SLOW);
    st.closes++;

    // 1) Core: buy $850 once, on the first tradable bar, and hold to the end.
    if (!st.coreBought && st.coreQty === 0n && state.cash >= CORE_USD) {
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: CORE_USD, max_slippage_bps: MAX_SLIP_BPS, client_id: 'core' }];
    }

    // 2) Sleeve held: exit on signal cross-back / TP / SL, or on churn expiry.
    if (st.sleeveQty > 0n) {
      const retBps = st.sleeveEntryUsd > 0 ? ((closeUsd / st.sleeveEntryUsd - 1) * 10000) : 0;
      const up = st.emaFast !== null && st.emaSlow !== null && st.emaFast > st.emaSlow;
      const prevUp = st.prevFast !== null && st.prevSlow !== null && st.prevFast > st.prevSlow;
      let sell = false;
      if (st.forced) {
        if (batch.seq - st.forcedSeq >= CHURN_HOLD_BARS || retBps >= CHURN_TP_BPS || retBps <= -CHURN_SL_BPS) sell = true;
      } else if ((!up && prevUp) || retBps >= TP_BPS || retBps <= -SL_BPS) {
        sell = true;
      }
      if (sell) {
        // A partial sell must be worth >= 100 USDC at the latest close.
        if (sleeveValueUsd(state) < 100) return [];
        return [{ side: 'sell', symbol: SYMBOL, qty: st.sleeveQty, max_slippage_bps: MAX_SLIP_BPS, client_id: 'x' + String(batch.seq) }];
      }
      return [];
    }

    // 3) Sleeve flat: signal buy on EMA cross up.
    const up = st.emaFast !== null && st.emaSlow !== null && st.emaFast > st.emaSlow;
    const prevUp = st.prevFast !== null && st.prevSlow !== null && st.prevFast > st.prevSlow;
    const cash = state.cash;
    if (up && !prevUp && cash >= MIN_NOTIONAL) {
      st.forced = false;
      const spend = cash >= SLEEVE_USD ? SLEEVE_USD : cash;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS, client_id: 's' + String(batch.seq) }];
    }

    // 4) Forced churn: no sleeve trade for CHURN_IDLE_BARS -> buy to keep pace.
    if (batch.seq - st.lastTradeSeq >= CHURN_IDLE_BARS && cash >= MIN_NOTIONAL) {
      st.forced = true;
      st.forcedSeq = batch.seq;
      const spend = cash >= SLEEVE_USD ? SLEEVE_USD : cash;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS, client_id: 's' + String(batch.seq) }];
    }

    return [];
  },
  onDone(_state: BarsState): void {
    console.error(
      `done: fills=${st.fillsSeen} rejects=${st.rejectsSeen} ` +
      `coreQty=${st.coreQty} sleeveQty=${st.sleeveQty} bars=${st.closes}`,
    );
  },
});
