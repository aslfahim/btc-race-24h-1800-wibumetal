# Keltner Breakout — BTC 24h Race Bot (@wibumetal)

[![make.fun](https://img.shields.io/badge/make.fun-btc--race--24h--20261201--1800-blue)](https://make.fun/c/btc-race-24h-20261201-1800)

Entry for the [Race a BTC trading bot live for 24 hours](https://make.fun/c/btc-race-24h-20261201-1800) bounty on [make.fun](https://make.fun).

## Strategy

A Keltner-channel breakout rider on one-minute CBBTC/USDC closes. The bot goes
all-in cash only when the close prints above the upper Keltner band
(EMA-10 + 3.0 × ATR-10) for two consecutive bars — a breakout with
follow-through, not a one-bar wick. It exits on a 200 bp trailing stop from the
peak close or after 480 bars at the latest, then waits 30 bars before looking
again. No shorts, no leverage, no floats, no clock, no randomness: all
arithmetic is integer fixed point, so two runs are byte-identical.

## Dev-window result (grade-local, process driver)

- Net PnL **+$39.64** on the 1,440-bar dev window (buy-and-hold: +$25.26)
- 4 trades (2 round trips), fees $1.64, max drawdown 1.94%
- Still **+$37.98 at 2× fees**; H1 +$29.86 / H2 +$2.65 (flat in chop)
- Deterministic: identical `action_log_sha256` across runs

## Files

- `main.ts` — the bot (Node 22, stdlib only, speaks `agent-fun/bars-replay/v1`)
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte-for-byte
- `LICENSE` — MIT
