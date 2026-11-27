// Steady Momentum Fisher — a paper-trading bot for the Pump.fun Sharpe Sprint.
//
// Idea: most new pump.fun coins die, a few run. This bot buys a new coin early — as soon
// as its size cap allows a counting round trip — stakes a small fixed amount, and always
// exits on a plan: take-profit, stop-loss, or a one-hour hold cap. Hourly returns stay
// small, frequent and positive instead of riding one moonshot or one blow-up, and Sharpe
// (hourly) rewards that steadiness, not the wildest PnL. (Chasing a rise that already
// happened buys the top of the spike, so there is no momentum filter: the exits below
// are what manage the trade.)
//
// How it works, per batch of the replay (hello, batch, done on stdin; one reply per batch):
//   - A coin becomes a candidate on its CreateEvent. It is decided once, within 30 minutes
//     of creation: buy as soon as the size cap lets it buy at least 0.01 SOL (so the round
//     trip counts toward the 20-mint bar). Otherwise it is dropped for good.
//   - A buy stakes min(size cap, 0.04 SOL), at most 5 open positions, at most 16 orders
//     per batch, and only when free cash covers the stake plus tx fees.
//   - A held position is sold in full when its value reaches +50% of its cost, falls to
//     -20% of its cost, or it has been held for 1 hour. All comparisons are exact BigInt
//     cross-multiplications on the curve's virtual reserves, so no floats anywhere.
//   - The harness closes a position itself when its curve completes or the replay ends;
//     those fills just clear the bot's tracking for that mint.
//
// Determinism: every decision comes from the replayed events alone. No clock, no
// environment, no randomness — the two graded executions produce identical action logs.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

/** Fixed stake per buy: 0.04 SOL. */
const STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 4n) / 100n;
/** A buy must be at least this big to count as a round trip: 0.01 SOL. */
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n;
/** Slippage allowed on fills: 10%. */
const SLIPPAGE_BPS = 1_000;
/** A coin is decided within this long after creation: 30 minutes of slots. */
const DECISION_WINDOW_SLOTS = 8_400;
/** Sell a position held this long: 1 hour of slots. */
const MAX_HOLD_SLOTS = 16_800;
/** Take-profit: sell when the position is worth 150% of its cost (+50%). */
const TAKE_PROFIT_NUM = 150n;
const TAKE_PROFIT_DEN = 100n;
/** Stop-loss: sell when the position is worth 80% of its cost (-20%). */
const STOP_LOSS_NUM = 80n;
const STOP_LOSS_DEN = 100n;

/** Coins created and not yet decided, in first-seen order: mint -> creation slot. */
const candidates = new Map<string, number>();
/** Entry slot of each filled buy, by mint. */
const entries = new Map<string, number>();

await runBot({
  onBatch(state, batch) {
    // Learn from the fills first: a filled buy starts the hold clock; a filled sell
    // or a harness close ends it.
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled') {
        entries.set(fill.mint, fill.decided_slot);
      } else if (fill.side === 'sell') {
        entries.delete(fill.mint);
      }
    }

    // New coins become candidates; completed ones leave.
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        candidates.set(event.mint, event.slot);
      } else if (event.event === 'CompleteEvent') {
        candidates.delete(event.mint);
        entries.delete(event.mint);
      }
    }

    // Drop candidates whose decision window has passed.
    for (const [mint, createdSlot] of candidates) {
      if (batch.slot - createdSlot > DECISION_WINDOW_SLOTS) candidates.delete(mint);
    }

    const orders: Array<BuyInput | SellInput> = [];
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();

    // Exits first: every held position is checked against its plan.
    const sellsPending = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell') sellsPending.add(pending.order.mint);
    }
    for (const [mint, holding] of state.positions) {
      if (sellsPending.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const entrySlot = entries.get(mint);
      // Value of the holding now, in lamports: tokens * virtual SOL / virtual tokens.
      const valueNum = holding.token_amount * curve.virtual_quote_reserves;
      const valueDen = curve.virtual_token_reserves;
      const cost = holding.cost_lamports;
      const takeProfit = valueNum * TAKE_PROFIT_DEN >= cost * TAKE_PROFIT_NUM * valueDen;
      const stopLoss = valueNum * STOP_LOSS_DEN <= cost * STOP_LOSS_NUM * valueDen;
      const tooOld = entrySlot !== undefined && batch.slot - entrySlot >= MAX_HOLD_SLOTS;
      if (takeProfit || stopLoss || tooOld) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        sellsPending.add(mint);
      }
    }

    // Entries: decide each candidate once, in first-seen order.
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    for (const [mint] of candidates) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) {
        candidates.delete(mint);
        continue;
      }
      // Buy early: as soon as the size cap lets a counting round trip in, take the
      // coin at whatever price the curve is at. The exits below manage the trade.
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      candidates.delete(mint);
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (free < amount + txFee) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      free -= amount + txFee;
      slots -= 1;
    }

    return orders;
  },
});
