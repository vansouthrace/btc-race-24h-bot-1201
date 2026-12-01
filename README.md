[![competition](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/competitions/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/vansouthrace/btc-race-24h-bot-1201/rank.svg)](https://make.fun/competitions/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/vansouthrace/btc-race-24h-bot-1201/reward.svg)](https://make.fun/competitions/btc-race-24h-20261201-1800)

# BTC 24h race bot — deep-dip reversion on cbBTC

A bot for the make.fun bounty [Race a BTC trading bot live for 24 hours](https://make.fun/competitions/btc-race-24h-20261201-1800). It trades Coinbase Wrapped BTC (cbBTC) against USDC, one minute at a time, starting from 1,000 USDC of paper money. Long-only, no leverage, no shorts, at most one order per batch.

## Strategy

Stay in cash and wait for a real dip, then buy the snap-back:

- **Entry:** flat, and the latest close is at least **70 bps below the highest close of the last 15 bars**. Buy with all cash.
- **Exit (take-profit):** the close is at least **140 bps above the entry fill price**. Sell everything.
- **Exit (stop-loss):** the close is at least **200 bps below the entry fill price**. Sell everything.
- **Exit (time cap):** 60 bars after the entry fill. Sell everything.

Why these numbers — measured on this competition's own dev window (1,440 one-minute bars, 30 Nov 18:00 UTC to 1 Dec 18:00 UTC), not copied from anywhere:

- The window trends up overall (+2.87%), but its sharp intraday dips snap back fast: a 15-minute drop of 40+ bps was followed by +19 bps on average over the next 15 minutes (73% of cases positive), and a 5-minute drop of 40+ bps by +38 bps (64% positive).
- A full-size round trip costs about 26 bps (4 bps fee + 2 bps slippage each way, plus pool impact), so only deep dips clear the cost hurdle. In backtests, frequent small-dip trading lost money to fees; rare, deep, patient trades won.
- The bot never chases and never averages down: no entry unless the dip is real, and one open position at most.

## Dev-window results (local grade, kit CLI)

| Metric | Value |
|---|---|
| Net PnL | **+$28.51 USDC** |
| Return | +2.85% |
| Trades | 6 (3 round trips, 3/3 winners) |
| Max drawdown | 0.76% |
| Fees paid | $2.44 USDC |
| Exposure | 8.26% of the window |

The strategy is positive on both halves of the dev window taken separately (+$12.15 on the first half, +$16.22 on the second, in a Python replica of the same rules that reproduces the official grade to the cent), and the neighbouring parameter choices (dip 60–75 bps, take-profit 120–140 bps) all land in the same +$23 to +$30 band, so the result is not a knife-edge fit.

## How it works

`main.ts` speaks `agent-fun/bars-replay/v1` directly (newline-delimited JSON on stdin/stdout, no SDK copy): one hello, one batch per minute, one reply per batch, then done. All decisions use integer basis-point math on the raw integer prices — no floating point, no wall clock, no environment, no randomness — so the two graded executions produce byte-identical action logs. Fills reported on each batch pin down the entry price and entry bar; the account snapshot is the source of truth for cash and quantity. Orders decided on the batch of the bar closing at minute *t* fill at the open of the next bar, with `max_slippage_bps` 300.
