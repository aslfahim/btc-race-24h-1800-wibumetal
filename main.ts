// Keltner Breakout — btc-race-24h-20261201-1800 (@wibumetal)
//
// Concept: ride strong upside breakouts and sit out the chop. The bot watches
// the Keltner channel (EMA midline plus an ATR multiple) on one-minute closes
// of CBBTC/USDC and goes all-in cash only when the close prints above the upper
// band for two bars in a row, i.e. a breakout with follow-through rather than a
// one-bar wick. It exits on a 200 bp trailing stop from the peak close, or after
// 480 bars (8 hours) at the latest, then waits 30 bars before looking again.
// No shorts, no leverage, no floats, no clock, no randomness: every number is a
// bigint in fixed point (EMA/ATR scaled by 1000), so two runs are identical.
//
// Tuned on the published dev window (1,440 bars, +2.66% drift, H1 rally then
// flat H2) with an exact replica of the harness fill model (4 bps fee, 2 bps
// slippage, constant-product impact vs the bar's open depth):
//   EMA 10, ATR 10 (Wilder), upper band = EMA + 3.0 x ATR, confirm 2 bars,
//   trail 200 bp, max hold 480 bars, cooldown 30 bars, warm-up 120 bars.
// Local sweep (offline replica): dev net PnL +$39.64, 4 trades (2 round trips),
// maxDD 1.94%, fees $1.64, still +$37.98 at 2x fees. The neighbourhood stays
// positive for EMA 8-28, multiplier 2.0-3.5, trail 100-10000 bp and hold
// 120-1440 bars, so the pick sits inside a broad positive region, not on a
// knife edge. H1 +$29.86 / H2 +$2.65 (flat in chop, does not churn).
// Dev trades: buy bar 185 ~$58,630 -> sell bar 665 ~$60,429 (max-hold exit);
// buy bar 769 ~$60,505 -> sell bar 1249 ~$61,128 (max-hold exit).
// Grade-local (process driver, commit edb3093) confirms the replica exactly:
// net PnL +$39.637721, 4 trades, win rate 1.0, maxDD 0.019393424, exposure
// 0.6667, fees $1.640078, 2x-fees PnL +$37.978732, guardrails met,
// action_log_sha256 3b774dd77b583cd8a32b667f8640404fd5a4c438a445c5ee9ce5b17564378f99,
// L1 regrade reproduced byte for byte (deterministic).
// Rejected in the sweep: multiplier 4.0 (-$14.11, band too wide to ever fire
// in time); EMA 6 (never fires); trail 75 bp (+$10.86, stop too tight, chopped
// out of the rally); a 1.5x multiplier with 1-bar confirmation (+$37.91 full
// window but -$13.69 in H2 — it churns in chop, so the tighter 3.0x/2-bar
// entry wins on robustness even though its headline is only slightly higher).
//
// Protocol: agent-fun/bars-replay/v1 via the vendored kit shim (vendor/).
// Orders decided on bar k fill at bar k+1's open, so every decision here uses
// closes already delivered in the batch being answered — fully causal.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Basis points per unit. */
const BPS = 10000n;
/** Fixed-point scale for the EMA and ATR (prices are integers at price_scale 5). */
const SCALE = 1000n;
/** Keltner midline: EMA of closes over this many bars. */
const EMA_PERIOD = 10;
/** ATR period (Wilder smoothing). */
const ATR_PERIOD = 10;
/** Upper band = EMA + MULT_X1000 / 1000 * ATR. */
const MULT_X1000 = 3000n;
/** Consecutive closes above the upper band required before entry. */
const CONFIRM_BARS = 2;
/** Trailing stop from the peak close, in basis points. */
const TRAIL_BPS = 200n;
/** Longest a position is held, in bars. */
const MAX_HOLD_BARS = 480;
/** Bars to wait after an exit before a new entry. */
const COOLDOWN_BARS = 30;
/** Bars of history required before the first entry. */
const WARMUP_BARS = 120;
/** Max slippage vs the latest close, in basis points (impact is ~7-9 bps). */
const MAX_SLIPPAGE_BPS = 300;
/** Minimum buy notional, 1 USDC in quote units. */
const MIN_NOTIONAL = 1000000n;

/** The bot's own state: indicators plus the position it is managing. */
interface BotState {
  /** Bars processed so far (including the current one). */
  barsSeen: number;
  /** EMA of closes, scaled by SCALE. */
  ema: bigint;
  /** Wilder ATR of true range, scaled by SCALE. */
  atr: bigint;
  /** Previous bar's close, for the true range. */
  prevClose: bigint;
  /** Consecutive closes above the upper band. */
  above: number;
  /** Peak close since the current position opened. */
  peakClose: bigint;
  /** Bars the current position has been held. */
  holdBars: number;
  /** Bars remaining before a new entry is allowed. */
  cooldown: number;
}

const s: BotState = {
  barsSeen: 0,
  ema: 0n,
  atr: 0n,
  prevClose: 0n,
  above: 0,
  peakClose: 0n,
  holdBars: 0,
  cooldown: 0,
};

/** Fold one bar's close into the EMA and ATR. */
function updateIndicators(close: bigint, high: bigint, low: bigint): void {
  if (s.barsSeen === 0) {
    s.ema = close * SCALE;
    s.atr = (high - low) * SCALE;
  } else {
    s.ema = (close * SCALE * 2n + s.ema * BigInt(EMA_PERIOD - 1)) / BigInt(EMA_PERIOD + 1);
    const d1 = high - low;
    const d2 = high > s.prevClose ? high - s.prevClose : s.prevClose - high;
    const d3 = low > s.prevClose ? low - s.prevClose : s.prevClose - low;
    const tr = d1 > d2 ? (d1 > d3 ? d1 : d3) : (d2 > d3 ? d2 : d3);
    s.atr = (tr * SCALE + s.atr * BigInt(ATR_PERIOD - 1)) / BigInt(ATR_PERIOD);
  }
  s.prevClose = close;
}

/** Decide this batch's orders from the bar that just closed. */
function onBatch(state: BarsState, _batch: Batch): OrderInput[] {
  const bar = state.latest.get(SYMBOL);
  if (bar === undefined || state.warmingUp) return [];
  const close = BigInt(bar.c);
  const high = BigInt(bar.h);
  const low = BigInt(bar.l);

  updateIndicators(close, high, low);
  s.barsSeen += 1;

  const held = state.positions.get(SYMBOL)?.qty ?? 0n;

  if (held > 0n) {
    // Manage the open position: trail the peak close, cap the hold.
    if (close > s.peakClose) s.peakClose = close;
    s.holdBars += 1;
    const trailHit = close * BPS < s.peakClose * (BPS - TRAIL_BPS);
    const holdHit = s.holdBars >= MAX_HOLD_BARS;
    if (trailHit || holdHit) {
      s.cooldown = COOLDOWN_BARS;
      s.peakClose = 0n;
      s.holdBars = 0;
      return [{ side: 'sell', symbol: SYMBOL, qty: held, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  // Flat: count the cooldown down, then look for a confirmed breakout.
  if (s.cooldown > 0) s.cooldown -= 1;
  const upper = s.ema + (s.atr * MULT_X1000) / SCALE;
  s.above = close * SCALE > upper ? s.above + 1 : 0;
  if (s.barsSeen > WARMUP_BARS && s.above >= CONFIRM_BARS && s.cooldown === 0 && state.cash >= MIN_NOTIONAL) {
    s.peakClose = close;
    s.holdBars = 0;
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }
  return [];
}

await runBars({ onBatch });
