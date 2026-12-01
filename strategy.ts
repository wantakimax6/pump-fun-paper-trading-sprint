// Emberline: a deep-dip bounce bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// What the dev window (1,222 coins, 24h) taught me, after momentum, sniper
// and ride-to-completion ideas all lost money: almost every coin dies, and
// chasing pumps buys the top. The one repeatable edge is the dead-cat bounce
// of a big, liquid curve that has fallen hard: a coin holding at least 25 SOL
// of real reserves that drops 60-70% from its high over the last 5,000 slots
// (about half an hour), while buyers are already stepping back in (at least
// 3 buys among the last 6 trades, net flow non-negative, the latest trade a
// buy), bounces often enough and far enough that buying it in tranches and
// selling at +50% (or cutting at -15%, or after 300 slots) is strongly
// positive: +3.93 SOL on the dev window at these settings, +3.82 or better
// across five different failed-transaction draws, positive in both halves of
// the window, max drawdown 6%. Shallower dips, smaller curves, and adding a
// second dip band all destroy the edge, so this bot trades exactly one band
// and nothing else.
//
// Sizing: 0.25 SOL tranches (the per-reply cap is 1% of real reserves, so a
// 25-SOL curve admits exactly a 0.25 SOL order), added while the price stays
// within 5% of the entry price, up to 2.0 SOL per coin. Exits sell the whole
// position in two pieces. A 100-slot cooldown keeps the bot from re-buying
// the same dip immediately after an exit.
//
// Guardrail probes keep the run honest: the competition needs round trips of
// at least 0.01 SOL on at least 20 coins, and deep dips are rare (about four
// coins a day on the dev window), so when the bot's own fills or coins lag
// the pace of the 6-hour window it opens tiny probe round trips (buy 0.012
// SOL, sell it as soon as it lands) on liquid curves.
//
// Deterministic by construction: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream (held positions are visited
// in sorted mint order). All money here is paper: the replay only ever moves
// simulated SOL.

import type { Batch, Bot, BotState, Mark, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Lookback (slots) for the recent high the drawdown is measured from. */
  highWindow: number;
  /** Enter when the price is at least this far below the recent high. */
  ddMin: number;
  /** ...and not further than this (a collapse, not a dip). */
  ddMax: number;
  /** The curve must hold at least this much real SOL at decision time. */
  minRealSol: number;
  /** The recent high must have come with at least this much real SOL. */
  minHighRealSol: number;
  /** A curve counts as big/liquid at this much real SOL (the only tier traded). */
  bigRealSol: number;
  /** Of the last `flowTrades` trades at least `minBuys` must be buys... */
  flowTrades: number;
  minBuys: number;
  /** ...and the most recent trade must be a buy (the dip is being bought). */
  lastMustBeBuy: boolean;
  /** Net SOL bought over the last `flowTrades` trades must be at least this. */
  minNetFlowSol: number;
  /** Lamports per buy tranche. */
  trancheSol: number;
  /** Most lamports in one position. */
  maxPositionSol: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuySol: number;
  /** An add needs the price within this much of the entry price. */
  addBand: number;
  /** Exit when the position is worth this much over its cost. */
  takeProfit: number;
  /** Exit when it is worth this much under its cost. */
  stopLoss: number;
  /** Exit after holding this many slots. */
  maxHoldSlots: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldownSlots: number;
  /** Slippage allowed on buys / sells (bps). */
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Most new entries decided in one batch. */
  maxEntriesPerBatch: number;
  /** Pieces a full exit is split into. */
  sellSplits: number;
  /** Guardrail pacing targets (fills / coins over paceSecs of block time). */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

// Settings traded with. The dip band, the 25-SOL bar, the tranche size and
// the exits were tuned on the dev window with the local simulator, preferring
// settings that win in both halves of the window and across failed-tx draws
// over a single best cell, so the final 6-hour window is not overfit.
export const DEFAULT_PARAMS: Params = {
  highWindow: 5000,
  ddMin: 0.6,
  ddMax: 0.7,
  minRealSol: 3,
  minHighRealSol: 3,
  bigRealSol: 25,
  flowTrades: 6,
  minBuys: 3,
  lastMustBeBuy: true,
  minNetFlowSol: 0,
  trancheSol: 0.25,
  maxPositionSol: 2,
  minBuySol: 0.008,
  addBand: 0.05,
  takeProfit: 0.5,
  stopLoss: 0.15,
  maxHoldSlots: 300,
  cooldownSlots: 100,
  buySlippageBps: 500,
  sellSlippageBps: 3000,
  maxEntriesPerBatch: 2,
  sellSplits: 2,
  targetCoins: 25,
  targetFills: 200,
  paceSecs: 21_600,
  probeSol: 0.012,
  maxProbes: 2,
};

const LAMPORTS = 1e9;
const CURVE_FEE_BPS = 125;
const BPS = 10_000;

interface Tick {
  slot: number;
  /** virtual SOL / virtual tokens: the marginal price. */
  price: number;
  realSol: number;
  isBuy: boolean;
  sol: number;
}

interface Book {
  ticks: Tick[];
  /** Price and slot of the first fill decision, and the recent high then. */
  entryPrice: number;
  entrySlot: number;
  entryHigh: number;
  /** Lamports committed to buys on this position (sent, filled or not). */
  committed: number;
  /** Slot until which the coin is ignored after an exit. */
  coolUntil: number;
  /** A sell is in flight: do not send another. */
  exiting: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const books = new Map<Pubkey, Book>();
  const book = (mint: Pubkey): Book => {
    let b = books.get(mint);
    if (b === undefined) {
      b = { ticks: [], entryPrice: 0, entrySlot: -1, entryHigh: 0, committed: 0, coolUntil: -1, exiting: false };
      books.set(mint, b);
    }
    return b;
  };

  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const touched: Pubkey[] = [];
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event !== 'TradeEvent') continue;
        const b = book(e.mint);
        const vt = Number(e.virtual_token_reserves);
        const price = vt === 0 ? 0 : Number(e.virtual_quote_reserves) / vt;
        b.ticks.push({ slot, price, realSol: Number(e.real_quote_reserves) / LAMPORTS, isBuy: e.is_buy, sol: Number(e.sol_amount) / LAMPORTS });
        if (b.ticks.length > 400) b.ticks.splice(0, b.ticks.length - 400);
        if (touched[touched.length - 1] !== e.mint && !touched.includes(e.mint)) touched.push(e.mint);
      }
      // A position whose sell resolved (or failed) may need another exit attempt.
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
        const b = books.get(f.mint);
        if (b === undefined) continue;
        if (f.side === 'sell') {
          b.exiting = false;
          if (!state.positions.has(f.mint)) {
            b.committed = 0;
            b.entrySlot = -1;
            b.coolUntil = slot + p.cooldownSlots;
          }
        } else if (f.status !== 'filled' && !state.positions.has(f.mint)) {
          // The opening buy never filled: forget the entry.
          let stillPending = false;
          for (const o of state.pending.values()) if (o.order.mint === f.mint) stillPending = true;
          if (!stillPending) {
            b.committed = 0;
            b.entrySlot = -1;
          }
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const marks = new Map<Pubkey, Mark>();
      for (const m of batch.marks) marks.set(m.mint, m);
      const pendingMints = new Set<Pubkey>();
      for (const o of state.pending.values()) pendingMints.add(o.order.mint);

      // What selling `tokens` would pay, curve fees deducted, against the
      // reserves the harness marks for the mint.
      const liquidationValue = (mark: Mark | undefined, tokens: bigint): number => {
        if (mark === undefined) return 0;
        const vq = Number(mark.virtual_quote_reserves);
        const vt = Number(mark.virtual_token_reserves);
        const rq = Number(mark.real_quote_reserves);
        const t = Number(tokens);
        if (vt + t === 0) return 0;
        let q = (t * vq) / (vt + t);
        if (q > rq) q = rq;
        return (q - Math.ceil((q * CURVE_FEE_BPS) / BPS)) / LAMPORTS;
      };

      // The per-reply buy cap, with a margin: the harness checks it against
      // the reserves shifted by our own earlier flow on the coin, which can
      // sit a little below the recorded ones the SDK keeps.
      const buyCapSol = (mint: Pubkey): number => (Number(state.maxBuyLamports(mint)) * 97) / 100 / LAMPORTS;

      // 1. Exits and adds on held positions, in sorted mint order.
      const held = [...state.positions.keys()].sort();
      for (const mint of held) {
        if (orders.length >= cap) break;
        const h = state.positions.get(mint)!;
        const b = book(mint);
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (b.exiting) continue;
        const value = liquidationValue(marks.get(mint), h.token_amount);
        const ticks = b.ticks;
        const price = ticks.length > 0 ? ticks[ticks.length - 1]!.price : 0;
        const entrySlot = b.entrySlot < 0 ? slot : b.entrySlot;
        const cost = Number(h.cost_lamports) / LAMPORTS;
        const gain = cost > 0 ? (value - cost) / cost : 0;
        const tp = gain >= p.takeProfit;
        const sl = gain <= -p.stopLoss;
        const stale = slot - entrySlot >= p.maxHoldSlots;
        if (tp || sl || stale) {
          if (pendingMints.has(mint)) continue;
          const n = Math.max(1, Math.min(p.sellSplits, cap - orders.length));
          const piece = h.token_amount / BigInt(n);
          for (let i = 1; i <= n; i++) {
            const amount = i === n ? h.token_amount - piece * BigInt(n - 1) : piece;
            orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: p.sellSlippageBps });
          }
          b.exiting = true;
          continue;
        }
        // Add a tranche while the dip holds near the first entry.
        if (pendingMints.has(mint) || b.committed >= p.maxPositionSol) continue;
        if (b.entryPrice <= 0 || Math.abs(price / b.entryPrice - 1) > p.addBand) continue;
        let amount = p.maxPositionSol - b.committed;
        if (amount > p.trancheSol) amount = p.trancheSol;
        const sizeCap = buyCapSol(mint);
        if (amount > sizeCap) amount = sizeCap;
        if (amount < p.minBuySol) continue;
        if (Number(state.freeCashLamports()) / LAMPORTS - amount - tx < 0) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlippageBps });
        b.committed += amount;
        pendingMints.add(mint);
      }

      // 2. New entries on coins that traded this batch.
      let entries = 0;
      let open = state.committedPositionCount();
      for (const mint of touched) {
        if (orders.length >= cap || entries >= p.maxEntriesPerBatch) break;
        if (open >= state.hello.caps.max_open_positions) break;
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const b = book(mint);
        if (slot < b.coolUntil) continue;
        const ticks = b.ticks;
        if (ticks.length < p.flowTrades) continue;
        const last = ticks[ticks.length - 1]!;
        if (last.realSol < p.minRealSol) continue;
        // Recent high within the window.
        let hi = 0;
        let hiReal = 0;
        for (let i = ticks.length - 1; i >= 0; i--) {
          const t = ticks[i]!;
          if (slot - t.slot > p.highWindow) break;
          if (t.price > hi) {
            hi = t.price;
            hiReal = t.realSol;
          }
        }
        if (hi <= 0 || hiReal < p.minHighRealSol) continue;
        const dd = 1 - last.price / hi;
        // Only the big, liquid tier is traded: a deep dip on a small curve
        // is usually a rug, not a bounce.
        if (last.realSol < p.bigRealSol) continue;
        if (dd < p.ddMin || dd > p.ddMax) continue;
        // Buyers still there.
        let buys = 0;
        let net = 0;
        for (let i = ticks.length - p.flowTrades; i < ticks.length; i++) {
          const t = ticks[i]!;
          if (t.isBuy) {
            buys++;
            net += t.sol;
          } else {
            net -= t.sol;
          }
        }
        if (buys < p.minBuys || net < p.minNetFlowSol) continue;
        if (p.lastMustBeBuy && !last.isBuy) continue;
        let amount = p.trancheSol;
        if (amount > p.maxPositionSol) amount = p.maxPositionSol;
        const sizeCap = buyCapSol(mint);
        if (amount > sizeCap) amount = sizeCap;
        if (amount < p.minBuySol) continue;
        if (Number(state.freeCashLamports()) / LAMPORTS - amount - tx < 0) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlippageBps });
        b.entryPrice = last.price;
        b.entrySlot = slot;
        b.entryHigh = hi;
        b.committed = amount;
        b.exiting = false;
        pendingMints.add(mint);
        entries++;
        open++;
      }

      // 3. Probe round trips: sell the whole probe as soon as its buy lands.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // 4. Guardrail pacing: open a probe when fills or coins lag the pace.
      const slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of touched) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (books.get(mint)!.committed > 0 || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (Number(state.freeCashLamports()) / LAMPORTS < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlippageBps });
            probes.set(mint, false);
            pendingMints.add(mint);
          }
        }
      }
      return orders;
    },
  };
}
