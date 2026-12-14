// Low-runup fresh-launch scalper for the pump.fun paper replay
// (agent-fun/replay/v2). Paper money only: no wallet, no chain, no network.
//
// What the dev data taught, and what this bot therefore does:
//
// 1. Friction is the opponent. The curve fee is about 1.25% a side and the
//    house caps one reply's buys at 1% of a coin's real SOL reserve, so a
//    fresh coin only allows a tiny first buy and the fixed transaction fee
//    is a real percentage of it. Buying everything, or buying after the
//    price has already run, loses to fees before it loses to the market.
// 2. The least-bad entries are quiet ones: price still within about 10% of
//    the launch price, a handful of non-creator buyers already in, the
//    creator's own buy modest and unsold, and little sell volume so far.
//    Momentum entries (many buyers, big reserve, price already up) and
//    dip entries (bought after a dump) both did worse in replay.
// 3. Winners are rare and right-tailed, losers are common and shallow, so
//    exits let a green trade run (wide take-profit, trailing stop) while
//    cutting a red one at a level the fees have not already consumed.
// 4. A paid place needs a 0.01 SOL round trip on at least 20 coins in the
//    6-hour final window and a net PnL above holding cash. The strict
//    filter alone trades too rarely for that, so entry quality is tiered
//    by pacing: strict first, then two relaxed tiers that only unlock
//    when the bot falls behind a 26-coin pace for the window. Relaxed
//    coins keep the same small stakes and exits, so filling the guardrail
//    costs as little as possible.
// 5. A rejected buy costs nothing, so a buy the slippage guard refuses is
//    retried on a later batch while the coin still qualifies (at most
//    three attempts per coin). Adds work the same way: as other buyers
//    grow the reserve, the 1% cap grows, and the bot tops a position up
//    toward its target stake while the price is still near launch.
//
// The strategy is a pure function of the batches it is fed: no clock, no
// randomness, no I/O. Block time comes from the events themselves, which
// keeps the two grading executions byte-identical.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ knobs
// Money knobs are lamports (1 SOL = 1e9); price knobs are ratios.

/** Entry tiers, strictest first. A tier unlocks only when pacing demands. */
interface Tier {
  maxAgeSlots: number;
  minRealLamports: bigint;
  maxRealLamports: bigint;
  maxCreatorBuyLamports: bigint;
  minBuyers: number;
  maxBuyers: number;
  maxRunup: number;
  maxSellShare: number;
}

const TIERS: Tier[] = [
  {
    // Strict: quiet launch, a few real buyers, price near launch.
    maxAgeSlots: 20,
    minRealLamports: 600_000_000n, // 0.6 SOL
    maxRealLamports: 25_000_000_000n, // 25 SOL
    maxCreatorBuyLamports: 500_000_000n, // 0.5 SOL
    minBuyers: 2,
    maxBuyers: 5,
    maxRunup: 0.1,
    maxSellShare: 0.25,
  },
  {
    // Mildly relaxed: one buyer is enough, a little more run-up allowed.
    maxAgeSlots: 20,
    minRealLamports: 600_000_000n,
    maxRealLamports: 25_000_000_000n,
    maxCreatorBuyLamports: 500_000_000n,
    minBuyers: 1,
    maxBuyers: 5,
    maxRunup: 0.12,
    maxSellShare: 0.35,
  },
  {
    // Fully relaxed: guardrail filler. Still no creator dump, still a
    // price that has not run away, still small stakes.
    maxAgeSlots: 30,
    minRealLamports: 450_000_000n, // 0.45 SOL
    maxRealLamports: 25_000_000_000n,
    maxCreatorBuyLamports: 1_000_000_000n, // 1 SOL
    minBuyers: 0,
    maxBuyers: 6,
    maxRunup: 0.15,
    maxSellShare: 0.5,
  },
];

/** Target total stake per coin, reached over the first buy plus adds. */
const TARGET_STAKE_LAMPORTS = 20_000_000n; // 0.02 SOL
/** Never send a first buy smaller than this (round trip must clear 0.01). */
const MIN_FIRST_BUY_LAMPORTS = 8_000_000n; // 0.008 SOL
/** Smallest add worth its transaction fee. */
const MIN_ADD_LAMPORTS = 5_000_000n; // 0.005 SOL
/** Adds only while the coin is young and still near its launch price. */
const ADD_MAX_AGE_SLOTS = 25;
const ADD_MAX_RUNUP = 0.12;
/** At most one add per coin per this many slots. */
const ADD_COOLDOWN_SLOTS = 3;
/** Buy attempts per coin, counting slippage rejects (which cost nothing). */
const MAX_BUY_ATTEMPTS = 3;
/** Slippage guards: tight-ish on buys, loose on exits. */
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 1_000;

// Exits, measured on estimated sell proceeds versus cost. Wide on the
// upside because winners are right-tailed; the stop sits beyond the
// round-trip fee so ordinary noise does not trigger it.
const TAKE_PROFIT = 0.4;
const STOP_LOSS = 0.1;
const TRAIL_ARM = 0.2;
const TRAIL_GIVEBACK = 0.1;
const MAX_HOLD_SLOTS = 120;
const STALE_SLOTS = 120;

// Pacing: 26 coins over a 6-hour window clears the 20-coin guardrail
// with room for failed transactions and early completions.
const PACE_TARGET_COINS = 26;
const PACE_WINDOW_SECONDS = 21_600;
const PACE_RELAX_BEHIND = 2;
const PACE_RELAX_FULL_BEHIND = 5;

// ------------------------------------------------------------------ types

/** Everything remembered about one coin since its CreateEvent. */
interface CoinWatch {
  mint: Pubkey;
  creator: Pubkey;
  createSlot: number;
  launchVirtualQuote: bigint;
  launchVirtualToken: bigint;
  creatorBuyLamports: bigint;
  creatorSold: boolean;
  buyers: Set<Pubkey>;
  buyVolumeLamports: bigint;
  sellVolumeLamports: bigint;
  lastTradeSlot: number;
  complete: boolean;
  /** First-buy attempts sent, counting rejects, across retries. */
  firstAttempts: number;
}

/** One coin we are buying, holding, or selling. */
interface OpenTrade {
  mint: Pubkey;
  firstDecidedSlot: number;
  lastBuySlot: number;
  /** Total lamports sent in buys (filled or in flight). */
  spentSent: bigint;
  attempts: number;
  /** Buys sent and not yet reported in a fill. */
  pendingBuys: number;
  /** Best estimated-proceeds ratio seen, for the trailing stop. */
  peakRatio: number;
  sellSent: boolean;
  /** Client ids of buys in flight, to match rejection fills. */
  pendingBuyIds: Map<string, bigint>;
}

// ---------------------------------------------------------------- helpers

function spotPrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/**
 * Estimated SOL proceeds of selling `tokens` into the curve now, before
 * the curve fee: constant-product output of the virtual reserves. The
 * impact-adjusted figure keeps exit thresholds honest on thin curves,
 * where our own sell moves the price against us.
 */
function estimatedProceeds(
  virtualQuote: bigint,
  virtualToken: bigint,
  tokens: bigint,
): number {
  const vq = Number(virtualQuote) / Number(LAMPORTS_PER_SOL);
  const vt = Number(virtualToken);
  const tk = Number(tokens);
  if (vt <= 0 || tk <= 0) return 0;
  return (vq * tk) / (vt + tk);
}

/** How far the current price sits above the launch price (0.1 = +10%). */
function runupRatio(watch: CoinWatch, virtualQuote: bigint, virtualToken: bigint): number {
  const launch = spotPrice(watch.launchVirtualQuote, watch.launchVirtualToken);
  if (launch <= 0) return Number.POSITIVE_INFINITY;
  return spotPrice(virtualQuote, virtualToken) / launch - 1;
}

/** Sell share of total volume so far; 0 when nothing has traded. */
function sellShare(watch: CoinWatch): number {
  const total = watch.buyVolumeLamports + watch.sellVolumeLamports;
  if (total === 0n) return 0;
  return Number(watch.sellVolumeLamports) / Number(total);
}

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

// ---------------------------------------------------------------- strategy

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

/**
 * Build the strategy. State lives in this closure, one instance per run,
 * so the two grading executions start from identical empty state.
 */
export function createStrategy(): Strategy {
  const watches = new Map<Pubkey, CoinWatch>();
  const trades = new Map<Pubkey, OpenTrade>();
  let firstBlockTime: number | null = null;
  let nowBlockTime = 0;
  let coinsBought = 0;
  let orderSeq = 0;

  /** Coins that should have been bought by now to stay on pace. */
  function paceDue(): number {
    if (firstBlockTime === null) return 0;
    const elapsed = Math.max(0, Math.min(PACE_WINDOW_SECONDS, nowBlockTime - firstBlockTime));
    return (PACE_TARGET_COINS * elapsed) / PACE_WINDOW_SECONDS;
  }

  /** Highest entry tier pacing currently allows (0 = strict only). */
  function allowedTier(): number {
    const behind = paceDue() - coinsBought;
    if (behind >= PACE_RELAX_FULL_BEHIND) return 2;
    if (behind >= PACE_RELAX_BEHIND) return 1;
    return 0;
  }

  /** Fold one batch's fills into trade state (rejects free a retry). */
  function observeFills(batch: Batch): void {
    for (const fill of batch.fills) {
      const trade = trades.get(fill.mint);
      if (trade === undefined) continue;
      const sentStake = trade.pendingBuyIds.get(fill.client_id);
      if (fill.side === 'buy' && sentStake !== undefined) {
        trade.pendingBuyIds.delete(fill.client_id);
        trade.pendingBuys -= 1;
        if (fill.status !== 'filled') {
          // Rejected (free) or failed (tx fee only): the lamports were
          // not spent on tokens, so they do not count toward the target,
          // and a first buy that never landed does not count for pacing.
          // Deleting the trade frees the coin for a retry while it still
          // qualifies; the watch keeps the attempt count.
          trade.spentSent -= sentStake;
          if (trade.spentSent <= 0n) {
            coinsBought = Math.max(0, coinsBought - 1);
            trades.delete(fill.mint);
          }
        }
      }
      if (fill.side === 'sell' && fill.status === 'filled') {
        // Position closed by us or by the harness; forget the trade so
        // the coin is never re-bought and memory stays bounded. A later
        // fill for the same mint finds no trade and is ignored.
        trades.delete(fill.mint);
        watches.delete(fill.mint);
      }
    }
  }

  /** Fold one batch's events into the watch table before deciding. */
  function observeEvents(batch: Batch): void {
    for (const event of batch.events) {
      if (event.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = event.block_time;
        if (event.block_time > nowBlockTime) nowBlockTime = event.block_time;
      }
      if (event.event === 'CreateEvent') {
        watches.set(event.mint, {
          mint: event.mint,
          creator: event.creator,
          createSlot: event.slot,
          launchVirtualQuote: BigInt(event.virtual_quote_reserves),
          launchVirtualToken: BigInt(event.virtual_token_reserves),
          creatorBuyLamports: 0n,
          creatorSold: false,
          buyers: new Set<Pubkey>(),
          buyVolumeLamports: 0n,
          sellVolumeLamports: 0n,
          lastTradeSlot: event.slot,
          complete: false,
          firstAttempts: 0,
        });
      } else if (event.event === 'TradeEvent') {
        const watch = watches.get(event.mint);
        if (watch === undefined) continue;
        const amount = BigInt(event.quote_amount);
        watch.lastTradeSlot = event.slot;
        if (event.is_buy) {
          watch.buyVolumeLamports += amount;
          if (event.user === watch.creator) watch.creatorBuyLamports += amount;
          else watch.buyers.add(event.user);
        } else {
          watch.sellVolumeLamports += amount;
          if (event.user === watch.creator) watch.creatorSold = true;
        }
      } else {
        const watch = watches.get(event.mint);
        if (watch !== undefined) watch.complete = true;
      }
    }
  }

  /** Drop watches too old to buy and not held, to bound memory. */
  function prune(slot: number): void {
    const oldest = TIERS[TIERS.length - 1].maxAgeSlots;
    for (const [mint, watch] of watches) {
      if ((slot - watch.createSlot > oldest || watch.complete) && !trades.has(mint)) {
        watches.delete(mint);
      }
    }
  }

  /**
   * Does this coin pass the given entry tier right now? Each condition
   * guards a known way fresh coins lose money: creator dumps, one-wallet
   * wash trading, entry after the pump, or a curve too thin to exit.
   */
  function passesTier(state: BotState, watch: CoinWatch, tier: Tier): boolean {
    if (watch.complete || watch.creatorSold) return false;
    if (watch.firstAttempts >= MAX_BUY_ATTEMPTS) return false;
    if (trades.has(watch.mint)) return false;
    const curve = state.curves.get(watch.mint);
    if (curve === undefined || curve.complete) return false;
    const age = state.slot - watch.createSlot;
    if (age < 0 || age > tier.maxAgeSlots) return false;
    if (curve.real_quote_reserves < tier.minRealLamports) return false;
    if (curve.real_quote_reserves > tier.maxRealLamports) return false;
    if (watch.creatorBuyLamports > tier.maxCreatorBuyLamports) return false;
    if (watch.buyers.size < tier.minBuyers || watch.buyers.size > tier.maxBuyers) {
      return false;
    }
    if (sellShare(watch) > tier.maxSellShare) return false;
    const runup = runupRatio(watch, curve.virtual_quote_reserves, curve.virtual_token_reserves);
    return runup <= tier.maxRunup;
  }

  /** May an open trade add toward its target stake on this batch? */
  function mayAdd(state: BotState, trade: OpenTrade): bigint {
    if (trade.sellSent || trade.spentSent >= TARGET_STAKE_LAMPORTS) return 0n;
    if (state.slot - trade.lastBuySlot < ADD_COOLDOWN_SLOTS) return 0n;
    const watch = watches.get(trade.mint);
    const curve = state.curves.get(trade.mint);
    if (watch === undefined || curve === undefined || curve.complete) return 0n;
    if (watch.creatorSold) return 0n;
    if (state.slot - watch.createSlot > ADD_MAX_AGE_SLOTS) return 0n;
    const runup = runupRatio(watch, curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (runup > ADD_MAX_RUNUP) return 0n;
    const room = TARGET_STAKE_LAMPORTS - trade.spentSent;
    const add = minBig(state.maxBuyLamports(trade.mint), room);
    return add >= MIN_ADD_LAMPORTS ? add : 0n;
  }

  /**
   * Exit decision for one held coin; true when it should be sold now.
   * Creator exit and hard stops come before profit-taking, so a coin
   * that is green and being dumped by its creator still leaves.
   */
  function shouldExit(state: BotState, trade: OpenTrade): boolean {
    const watch = watches.get(trade.mint);
    const curve = state.curves.get(trade.mint);
    const holding = state.positions.get(trade.mint);
    if (curve === undefined || holding === undefined) return false;
    if (curve.complete) return false; // the harness closes completed curves
    if (trade.pendingBuys > 0) return false; // let in-flight adds land first
    if (watch !== undefined && watch.creatorSold) return true;
    if (state.slot - trade.firstDecidedSlot >= MAX_HOLD_SLOTS) return true;
    if (watch !== undefined && state.slot - watch.lastTradeSlot >= STALE_SLOTS) {
      return true;
    }
    const costSol = Number(holding.cost_lamports) / Number(LAMPORTS_PER_SOL);
    if (costSol <= 0) return false;
    const proceeds = estimatedProceeds(
      curve.virtual_quote_reserves,
      curve.virtual_token_reserves,
      holding.token_amount,
    );
    const ratio = proceeds / costSol - 1;
    if (ratio > trade.peakRatio) trade.peakRatio = ratio;
    if (ratio <= -STOP_LOSS) return true;
    if (trade.peakRatio >= TRAIL_ARM && ratio <= trade.peakRatio - TRAIL_GIVEBACK) {
      return true;
    }
    return ratio >= TAKE_PROFIT;
  }

  function sendBuy(
    orders: OrderInput[],
    trade: OpenTrade,
    stake: bigint,
    slot: number,
  ): void {
    orderSeq += 1;
    const clientId = `b${orderSeq}`;
    orders.push({
      side: 'buy',
      mint: trade.mint,
      quote_lamports: stake,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
      client_id: clientId,
    });
    trade.pendingBuyIds.set(clientId, stake);
    trade.pendingBuys += 1;
    trade.spentSent += stake;
    trade.attempts += 1;
    trade.lastBuySlot = slot;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    observeFills(batch);
    observeEvents(batch);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    // 1) Exits first: freeing a slot matters more than a new entry, and a
    //    delayed exit on a dumping coin is the expensive mistake.
    for (const trade of trades.values()) {
      if (orders.length >= maxOrders) break;
      if (trade.sellSent) continue;
      const holding = state.positions.get(trade.mint);
      if (holding === undefined) continue;
      if (shouldExit(state, trade)) {
        orderSeq += 1;
        orders.push({
          side: 'sell',
          mint: trade.mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
          client_id: `s${orderSeq}`,
        });
        trade.sellSent = true;
      }
    }

    // 2) Adds to open trades that are still young and near launch price.
    for (const trade of trades.values()) {
      if (orders.length >= maxOrders) break;
      const add = mayAdd(state, trade);
      if (add === 0n || freeCash < add + txFee) continue;
      sendBuy(orders, trade, add, state.slot);
      freeCash -= add + txFee;
    }

    // 3) New entries, strict tier first, relaxed tiers only as far as
    //    pacing allows. First-seen scan order is deterministic.
    const tierLimit = allowedTier();
    let openSlots =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    for (let tierIndex = 0; tierIndex <= tierLimit; tierIndex += 1) {
      const tier = TIERS[tierIndex];
      for (const watch of watches.values()) {
        if (orders.length >= maxOrders || openSlots <= 0) break;
        if (!passesTier(state, watch, tier)) continue;
        const stake = minBig(state.maxBuyLamports(watch.mint), TARGET_STAKE_LAMPORTS);
        if (stake < MIN_FIRST_BUY_LAMPORTS) continue;
        if (freeCash < stake + txFee) continue;
        const trade: OpenTrade = {
          mint: watch.mint,
          firstDecidedSlot: state.slot,
          lastBuySlot: state.slot,
          spentSent: 0n,
          attempts: 0,
          pendingBuys: 0,
          peakRatio: Number.NEGATIVE_INFINITY,
          sellSent: false,
          pendingBuyIds: new Map<string, bigint>(),
        };
        trades.set(watch.mint, trade);
        watch.firstAttempts += 1;
        sendBuy(orders, trade, stake, state.slot);
        coinsBought += 1;
        freeCash -= stake + txFee;
        openSlots -= 1;
      }
    }

    prune(state.slot);
    return orders;
  }

  return { onBatch };
}
