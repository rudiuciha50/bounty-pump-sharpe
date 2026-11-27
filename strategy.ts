// make.fun · Pump.fun Sharpe Sprint — trading strategy.
//
// The replay sends one batch per slot. Each batch carries that slot's universe events (creates,
// trades, completes), fresh marks, the fills resolved since the last batch and the resulting
// account. Our job per batch is to return the orders for that slot.
//
// Shape of the edge, from the dev window:
//   * A pump.fun price is a pure function of the curve, and market cap scales with the square of the
//     real SOL reserve (`real_quote_reserves`). The curve is spent near ~85 SOL.
//   * Launch sniping is not free money: tickets are cheap but the 95 bps protocol fee plus the 30 bps
//     creator fee is charged on both legs, and most fresh coins die. Many small round trips bleed
//     the account even when each entry looked good at the time.
//   * Coins that have already printed hundreds of trades are the ones still alive at the end of the
//     window; a coin with 400+ ticks has proved it carries real flow.
//
// So the policy is patient and low-frequency: one buy per coin, only after MIN_TICKS trades, only
// while the curve still has room to move (reserve under MAX_ENTRY_RESERVE), sized to the harness's
// own per-mint cap under a hard ceiling, and held until the reserve is TARGET_NUM/TARGET_DEN of the
// entry reserve or the position has aged out. The score is an hourly Sharpe ratio, so a smooth
// equity line beats a single moonshot: no stop loss (a stop pays the fee twice), and the target is a
// +60% reserve gain rather than a 4x that usually never arrives.
//
// State machine per coin:
//
//     unseen ──create/trade──▶ tracking ──ticks ≥ MIN_TICKS, reserve in band──▶ armed
//        ▲                        │                                              │
//        └────── complete ────────┴──────────────────────────────────────────────┤
//                                                                                ▼
//                                                                          committed ──▶ closed
//
// Determinism: no clock, no randomness, no I/O. Every iteration is over insertion-ordered Maps or
// the batch's own event array, so replays are byte-identical.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

/** 10 000 bps = 100%. */
const BPS = 10_000n;

/** A buy must be big enough to be worth its fixed fee. */
const MIN_STAKE = LAMPORTS_PER_SOL / 500n;
/** Hard ceiling on any single buy, whatever the curve's 1% cap allows. */
const MAX_STAKE = LAMPORTS_PER_SOL;
/** The harness caps one reply's buys on one mint at this share of that mint's real reserve. */
const RESERVE_SHARE_BPS = 100n;

/** Trades a coin must have printed before we consider it a survivor. */
const MIN_TICKS = 400;
/** Above this real reserve the curve cannot still double, so the entry is not worth a slot. */
const MAX_ENTRY_RESERVE = 60n * LAMPORTS_PER_SOL;
/** Exit when reserve × DEN ≥ entry reserve × NUM, i.e. a +60% reserve gain. */
const TARGET_NUM = 8n;
const TARGET_DEN = 5n;
/** Recycle a position that has not reached its target after this many slots. */
const MAX_HOLD_SLOTS = 200;
/**
 * Buys a single mint may absorb, counted across the whole run. One is the norm; a second only
 * happens after a buy that never traded (rejected or failed), which costs us nothing but the tx fee
 * and must not be paid twice on a coin that keeps refusing fills.
 */
const MAX_ENTRIES_PER_COIN = 2;

/** Where a coin is in its life, as far as this strategy is concerned. */
type Phase = 'tracking' | 'committed' | 'closed';

interface Coin {
  phase: Phase;
  /** TradeEvent ticks seen so far. */
  ticks: number;
  /** Last known real SOL reserve (0n before the first trade). */
  reserve: bigint;
  /**
   * The reserve one tick earlier. Kept only to tell a coin that is still being accumulated from one
   * that is bleeding out on the tick we happen to price it on.
   */
  prevReserve: bigint;
  /** Real reserve at our entry; 0n while unheld, so an exit can never fire on a coin we don't own. */
  entryReserve: bigint;
  /** Slot of our entry, for the age-based recycle. */
  entrySlot: number;
  /** Buys we have written on this coin. Bounded, so a coin cannot cost a slot forever. */
  attempts: number;
}

/** Per-mint state, keyed by mint. Insertion order = the order coins first appeared. */
const book = new Map<string, Coin>();

function coinFor(mint: string): Coin {
  let coin = book.get(mint);
  if (coin === undefined) {
    coin = {
      phase: 'tracking',
      ticks: 0,
      reserve: 0n,
      prevReserve: 0n,
      entryReserve: 0n,
      entrySlot: -1,
      attempts: 0,
    };
    book.set(mint, coin);
  }
  return coin;
}

/**
 * Roll a coin back to plain tracking after a buy that never became a position (rejected before it
 * traded, or failed to execute). The slot we reserved by writing the order is gone with the fill,
 * but the shim still counts the mint in committedPositionCount() until the fill lands, so leaving
 * the coin in `committed` would leave our own accounting permanently out of step with the harness:
 * no position to sell, no slot to reuse on that mint, and a stale entry reserve that could arm an
 * exit the moment the coin is retried. Clearing it is what keeps the two books equal.
 */
function releaseAfterUnfilledBuy(mint: string): void {
  const coin = book.get(mint);
  if (coin === undefined) return;
  if (coin.phase !== 'committed') return;
  coin.phase = 'tracking';
  coin.entryReserve = 0n;
  coin.entrySlot = -1;
}

export const strategy: Bot = {
  onHello(state: BotState) {
    // stderr only — stdout is reserved for protocol replies.
    console.error(
      `hello: ${state.hello.protocol}, capital ${state.cash} lamports, ` +
        `max ${state.hello.caps.max_open_positions} positions, ` +
        `${state.hello.caps.max_orders_per_batch} orders/batch`,
    );
  },

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];

    // --- 0. refund-protect the slot accounting ----------------------------------------------
    // A buy we wrote last slot can come back rejected (the coin moved, the cap shrank) or failed
    // (the transaction died). Either way we hold nothing on that mint, so the coin goes back to
    // tracking and may be retried; leaving it `committed` would book a position that does not
    // exist and hold a fake entry reserve forever. Do this before the exits so a mint that was
    // released this batch is not asked to sell tokens it never had.
    for (const fill of batch.fills) {
      if (fill.side !== 'buy') continue;
      if (fill.status === 'filled') continue;
      releaseAfterUnfilledBuy(fill.mint);
    }

    // --- 1. fold this slot's events into the book -------------------------------------------
    // A TradeEvent's reserves are post-trade, so the last trade on a mint in this slot is the mark
    // every decision below is taken on.
    for (const ev of batch.events) {
      const coin = coinFor(ev.mint);
      if (ev.event === 'CreateEvent') {
        coin.phase = 'tracking';
        coin.ticks = 0;
        coin.reserve = 0n;
        coin.prevReserve = 0n;
      } else if (ev.event === 'TradeEvent') {
        coin.ticks += 1;
        coin.prevReserve = coin.reserve;
        coin.reserve = BigInt(ev.real_quote_reserves);
      } else {
        // CompleteEvent: the harness closed anything we held; the mint is dead for us.
        coin.phase = 'closed';
        coin.reserve = 0n;
        coin.prevReserve = 0n;
      }
    }

    // --- 2. exits first, so a sell frees a slot for this batch's entries ----------------------
    let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const heldMints = new Set<string>();
    for (const [mint, position] of state.positions) {
      heldMints.add(mint);
      const coin = book.get(mint);
      if (coin === undefined || coin.entryReserve === 0n) continue;

      const hitTarget = coin.reserve * TARGET_DEN >= coin.entryReserve * TARGET_NUM;
      const agedOut = state.slot - coin.entrySlot >= MAX_HOLD_SLOTS;
      if (!hitTarget && !agedOut) continue;

      const sell: SellInput = {
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        // Marks are fresh; the wide band only avoids a refusal on a stale quote.
        max_slippage_bps: 10_000,
      };
      orders.push(sell);
      freeSlots += 1;
    }

    // --- 3. entries: one buy per armed coin, in this slot's event order ----------------------
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    const maxOrders = state.hello.caps.max_orders_per_batch;

    for (const ev of batch.events) {
      if (freeSlots <= 0) break;
      if (orders.length >= maxOrders) break;
      if (ev.event !== 'TradeEvent') continue;

      const mint = ev.mint;
      const coin = coinFor(mint);
      if (coin.phase !== 'tracking') continue;
      if (coin.ticks < MIN_TICKS) continue; // not a survivor yet
      if (coin.reserve <= 0n) continue; // no mark to price against
      if (coin.reserve >= MAX_ENTRY_RESERVE) continue; // upside spent
      if (coin.attempts >= MAX_ENTRIES_PER_COIN) continue; // this mint has had its chances
      // Skip a curve that is falling on the tick we would buy it on. A survivor whose reserve is
      // bleeding is a coin being sold into, and buying the last tick of a dump is how a strategy
      // that only enters strong names still ends up long the weak ones.
      if (coin.prevReserve > 0n && coin.reserve < coin.prevReserve) continue;
      if (heldMints.has(mint) || state.pending.has(mint)) continue;

      // Size: the mint's own 1%-of-reserve cap, under our absolute ceiling.
      const perMintCap = state.maxBuyLamports(mint);
      const share = (coin.reserve * RESERVE_SHARE_BPS) / BPS;
      let stake = share < MAX_STAKE ? share : MAX_STAKE;
      if (perMintCap > 0n && perMintCap < stake) stake = perMintCap;
      if (stake < MIN_STAKE) continue;
      if (stake + txFee > freeCash) continue;

      const buy: BuyInput = {
        side: 'buy',
        mint,
        quote_lamports: stake,
        max_slippage_bps: 10_000,
      };
      orders.push(buy);

      coin.phase = 'committed';
      coin.entryReserve = coin.reserve;
      coin.entrySlot = state.slot;
      coin.attempts += 1;
      heldMints.add(mint);
      freeCash -= stake + txFee;
      freeSlots -= 1;
    }

    return orders;
  },

  onDone(state: BotState, done) {
    // The harness flattened whatever was still open before this callback runs, so the account here
    // is the closing one. Logged for the dev run only; stdout stays protocol-only.
    let committed = 0;
    for (const coin of book.values()) if (coin.entryReserve > 0n) committed += 1;
    console.error(
      `done: ${done.reason}, ${book.size} coins seen, ${committed} entries, ` +
        `closing cash ${state.cash} lamports, ${state.positions.size} open`,
    );
  },
};
