// Dip-reversion bot for cbBTC (CBBTC/USDC) on the make.fun bars-replay/v1 harness.
//
// Strategy, designed from this competition's own dev window (1,440 one-minute
// bars, 2026-11-30 18:00 UTC to 2026-12-01 18:00 UTC):
//   - The window trends up overall (+2.87%) but its sharp intraday dips snap
//     back fast: a 15-minute drop of 40+ bps was followed, on average, by
//     +19 bps over the next 15 minutes (73% of cases positive), and a 5-minute
//     drop of 40+ bps by +38 bps (64% positive). One-minute returns show a
//     small positive lag-1 autocorrelation, so the snap-back starts at once.
//   - A full-size round trip costs ~26 bps (4 bps fee + 2 bps slippage each
//     way, plus ~7-15 bps of pool impact at this depth), so only deep dips
//     clear the cost hurdle. Frequent small-dip trading loses money to fees;
//     rare, deep, patient trades win.
//   - So: stay in cash, wait for a deep dip, buy full size, and exit on a
//     fixed profit target, a hard stop, or a time cap — whichever comes first.
//     Never chase: no entry unless the dip is real, no averaging down.
//
// Rules (all in integer basis points, computed on raw integer prices):
//   - ENTRY: flat, and the latest close is at least 70 bps below the highest
//     close of the last 15 bars (current bar included). Buy with all cash.
//   - EXIT (take-profit): latest close is at least 140 bps above the fill
//     price of the entry. Sell the whole position.
//   - EXIT (stop-loss): latest close is at least 200 bps below the fill
//     price. Sell the whole position.
//   - EXIT (time cap): 60 bars have passed since the entry fill. Sell.
//   - At most one order per batch. Long-only, no leverage, no shorts.
//   - Deterministic: no clock, no environment, no randomness. The only state
//     is the close history, the entry fill price, and the entry bar.
//
// The bot speaks agent-fun/bars-replay/v1 directly (newline-delimited JSON on
// stdin/stdout): one hello, one batch per minute, one reply per batch, then
// done. Orders decided on the batch of the bar closing at minute t fill at
// the open of the next bar.

import { createInterface } from 'node:readline';

const PROTOCOL = 'agent-fun/bars-replay/v1';
const SYMBOL = 'CBBTC';

// Strategy parameters (basis points).
const LOOKBACK_BARS = 15; // rolling window for the dip reference high
const DIP_BPS = 70; // entry: close this far below the 15-bar high
const TAKE_PROFIT_BPS = 140; // exit: close this far above the entry fill
const STOP_LOSS_BPS = 200; // exit: close this far below the entry fill
const MAX_HOLD_BARS = 60; // exit: this many bars after the entry fill
const MAX_SLIPPAGE_BPS = 300; // generous: the fill is the next bar's open

const BPS = 10000n;

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Fill {
  client_id: string;
  symbol: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected';
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}

interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
}

// ---------------------------------------------------------------- bot state

const closes: bigint[] = []; // latest close per bar, oldest first
let cash = 0n; // quote units (micro-USDC)
let heldQty = 0n; // base units (10^-8 CBBTC)
let entryPrice = 0n; // fill price of the open position (raw price units)
let entrySeq = -1; // seq of the batch that reported the entry fill
let warmupBars = 0; // batches before the scored window; orders on them are rejected
let orderCounter = 0;

function nextClientId(): string {
  orderCounter += 1;
  return `dip${orderCounter}`;
}

/** Highest close of the last LOOKBACK_BARS bars, or null when too few bars. */
function rollingHigh(): bigint | null {
  if (closes.length < LOOKBACK_BARS) return null;
  let high = closes[closes.length - LOOKBACK_BARS];
  for (let i = closes.length - LOOKBACK_BARS + 1; i < closes.length; i++) {
    if (closes[i] > high) high = closes[i];
  }
  return high;
}

/** True when `price` sits at least `bps` below `reference` (integer math). */
function downAtLeastBps(reference: bigint, price: bigint, bps: number): boolean {
  return (reference - price) * BPS >= reference * BigInt(bps);
}

/** True when `price` sits at least `bps` above `reference` (integer math). */
function upAtLeastBps(reference: bigint, price: bigint, bps: number): boolean {
  return (price - reference) * BPS >= reference * BigInt(bps);
}

// ---------------------------------------------------------------- decisions

function decide(batch: Batch): unknown[] {
  const orders: unknown[] = [];
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return orders;

  const close = BigInt(bar.c);
  closes.push(close);
  if (closes.length > 240) closes.shift();

  // Reconcile fills reported on this batch: a buy fill opens the position,
  // a sell fill closes it. The account snapshot is the source of truth for
  // cash and quantity; fills only pin down the entry price and entry bar.
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      entryPrice = BigInt(fill.price);
      entrySeq = batch.seq;
    } else if (fill.side === 'sell') {
      entryPrice = 0n;
      entrySeq = -1;
    }
  }

  // Warm-up batches (before the scored window) cannot trade; skip them.
  // Without a warm-up hello.warmup_bars is absent and this never triggers.
  if (batch.seq < warmupBars) return orders;

  const holding = heldQty > 0n;

  if (holding) {
    // Exit rules, checked in order: profit target, stop-loss, time cap.
    const takeProfit = upAtLeastBps(entryPrice, close, TAKE_PROFIT_BPS);
    const stoppedOut = downAtLeastBps(entryPrice, close, STOP_LOSS_BPS);
    const timedOut = entrySeq >= 0 && batch.seq - entrySeq >= MAX_HOLD_BARS;
    if (takeProfit || stoppedOut || timedOut) {
      orders.push({
        side: 'sell',
        client_id: nextClientId(),
        symbol: SYMBOL,
        qty: heldQty.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
    return orders;
  }

  // Entry rule: flat, and the close has dipped DIP_BPS below the 15-bar high.
  const high = rollingHigh();
  if (high !== null && downAtLeastBps(high, close, DIP_BPS) && cash > 1000000n) {
    orders.push({
      side: 'buy',
      client_id: nextClientId(),
      symbol: SYMBOL,
      notional_quote_units: cash.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return orders;
}

// ---------------------------------------------------------------- wire loop

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let seenHello = false;

  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Record<string, unknown>;

    if (msg.type === 'hello') {
      if (seenHello) throw new Error('second hello');
      if (msg.protocol !== PROTOCOL) throw new Error(`unknown protocol ${msg.protocol}`);
      seenHello = true;
      const capital = msg.capital as { quote_units: string };
      cash = BigInt(capital.quote_units);
      warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
      continue;
    }

    if (msg.type === 'batch') {
      if (!seenHello) throw new Error('batch before hello');
      const batch = msg as unknown as Batch;
      cash = BigInt(batch.account.cash_quote_units);
      const pos = batch.account.positions.find((p) => p.symbol === SYMBOL);
      heldQty = pos === undefined ? 0n : BigInt(pos.qty);
      const orders = decide(batch);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
      continue;
    }

    if (msg.type === 'done') {
      return;
    }

    throw new Error(`unknown message type ${String(msg.type)}`);
  }

  throw new Error('input ended before done');
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
