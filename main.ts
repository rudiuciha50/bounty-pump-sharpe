// make.fun · Pump.fun Sharpe Sprint — entry point.
//
// The grader runs this file directly (`node main.ts`, Node 22.18+, types stripped on the fly), so
// there is no build step and nothing to install. Everything protocol-shaped — hello/batch/done on
// stdin, one reply per batch on stdout, the account and curve bookkeeping, client ids, order
// validation — belongs to the vendored shim in vendor/makefun-bot.ts. This module only wires our
// strategy into it and reports the one diagnostic line the harness's own stderr can carry.
//
// Two harness rules drive the strategy and are worth stating here because they are easy to get
// wrong when reading it:
//
//   * all buys a single reply sends on one mint share one size cap, 1% of that mint's real SOL
//     reserve, so the strategy commits once per coin instead of splitting a stake;
//   * a mint occupies a position slot as soon as its buy is written, filled or not, which is what
//     BotState.committedPositionCount() already accounts for.
//
// Determinism: no clock, no environment, no Math.random, no network. Two graded executions of this
// program therefore emit the same action log.

import { PROTOCOL, runBot, ProtocolError, OrderError } from './vendor/makefun-bot.ts';
import { strategy } from './strategy.ts';

/** The only protocol this build speaks; a mismatch is a bug here, not a market decision. */
const EXPECTED_PROTOCOL = PROTOCOL;

let run: Awaited<ReturnType<typeof runBot>>;
try {
  run = await runBot(strategy);
} catch (err) {
  // The shim's protocol and order errors are ours to explain; anything else is a real crash and is
  // re-thrown so the grader sees the failure instead of a clean-looking finish.
  if (err instanceof ProtocolError) throw new Error(`protocol: ${err.message}`);
  if (err instanceof OrderError) throw new Error(`order: ${err.message}`);
  throw err;
}

const { done, batches, state } = run;
const openPositions = done.account.positions.length;
const closingCash = done.account.cash_lamports;

if (state.hello.protocol !== EXPECTED_PROTOCOL) {
  console.error(`warning: answered ${state.hello.protocol}, built for ${EXPECTED_PROTOCOL}`);
}

console.error(
  `replay finished (${done.reason}): ${batches} batches answered, ` +
    `${closingCash} lamports cash, ${openPositions} positions left open`,
);

// An aborted replay still closes the account; the grader judges the log, so there is nothing to
// undo here — but say it loudly enough that a dev run never reads a truncated tape as a good one.
if (done.reason !== 'end_of_data') {
  console.error('warning: the replay ended early; the run covers only part of the window');
}
