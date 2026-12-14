// Entry point for the pump.fun paper-replay bot.
//
// The grader runs `node /bot/main.ts` and speaks agent-fun/replay/v2 over
// stdin/stdout: a hello (capital, caps, fees, latency), then one batch per
// slot carrying that slot's Create/Trade/Complete events, marks for held
// coins, and the fills of earlier orders. Each batch is answered with a
// list of paper buy/sell orders. Nothing here touches a real wallet, a
// real chain, or the network: the 10 SOL are paper, every fill is
// simulated by the house scorer, and the strategy is deterministic, so
// the two grading executions produce byte-identical action logs.
//
// Layout: this file only wires the vendored SDK shim (vendor/makefun-bot.ts,
// a byte-identical copy of the kit's sdk/ts/makefun-bot.ts) to the strategy
// in strategy.ts, where all trading decisions and their reasoning live.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
