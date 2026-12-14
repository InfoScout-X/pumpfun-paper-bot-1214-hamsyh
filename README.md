[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/InfoScout-X/pumpfun-paper-bot-1214-hamsyh/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/InfoScout-X/pumpfun-paper-bot-1214-hamsyh/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

# Fresh-launch scalper (paper only)

A deterministic paper-trading bot for the make.fun pump.fun replay
(agent-fun/replay/v2). It starts with 10 SOL of paper money, trades
pump.fun mints on recorded chain data, and is ranked on net PnL after
fees. Nothing is traded for real: no wallet, no chain, no network.

## Strategy

Friction is the opponent: the curve fee is about 1.25% a side, the house
caps one reply's buys at 1% of a coin's real SOL reserve, and the fixed
transaction fee is a real percentage of a fresh coin's tiny first buy.
Replaying the dev window showed momentum entries (many buyers, price
already up) and dip entries (buying after a dump) both losing to fees,
while quiet launches lost least. So the bot is selective, small, and
patient with winners:

- **Entry, strict tier:** coin at most 20 slots old; real SOL reserve
  0.6-25 SOL; creator bought at most 0.5 SOL and has not sold; 2-5
  distinct non-creator buyers; sell volume at most 25% of total; price
  at most 10% above the launch price.
- **Stake and adds:** target 0.02 SOL per coin. The first buy is at
  least 0.008 SOL and never above the 1% cap; as other buyers grow the
  reserve the bot adds toward the target while the coin is young and
  still within 12% of launch. One position per coin, at most five held.
  A buy refused by the 300 bps slippage guard costs nothing and is
  retried while the coin still qualifies, at most three attempts.
- **Exits, first trigger wins:** creator sells; 120-slot time stop; 120
  slots without a trade; -10% stop-loss on estimated proceeds; a 10%
  trailing stop armed at +20%; +40% take-profit.
- **Guardrail pacing:** a paid place needs a 0.01 SOL round trip on at
  least 20 coins in the 6-hour window and a PnL above holding cash.
  The bot tracks pace against 26 coins per window and unlocks two
  relaxed entry tiers (down to 0 buyers, 15% run-up, 0.45 SOL reserve
  floor) only when it falls behind, keeping the same stakes and exits
  so guardrail coins cost as little as possible.

## Layout

- `main.ts` - entry point the grader runs; wires the SDK to the strategy.
- `strategy.ts` - all trading decisions, with the reasoning inline.
- `vendor/makefun-bot.ts` - the kit's TypeScript SDK shim, vendored
  byte for byte.
- `LICENSE` - MIT (SPDX-License-Identifier: MIT).

The strategy is a pure function of the batches it is fed: no clock, no
randomness, no I/O. Block time is read from the events themselves, so
the two grading executions match byte for byte.
