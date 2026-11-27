// CleanSharpe — a steady paper-trading bot for the pump.fun Sharpe Sprint.
//
// Idea: hourly Sharpe rewards many small, controlled wins, not one moonshot.
// So the bot only buys mature curves with broad, accelerating buy pressure,
// sizes in small, takes quick partial profits through pyramiding into strength,
// and cuts losers fast with a tight stop and a trailing stop. A pacing probe
// keeps the run above the guardrails (at least 20 distinct mints, round trips
// of at least 0.01 SOL) even on quiet stretches of the window.
//
// Deterministic by construction: no clock, no randomness, no environment reads.
// Every decision comes from the batch stream, and maps are iterated in the
// insertion order the stream gives them, so two runs agree byte for byte.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

/** All tunables in one place, so the strategy can be swept without touching logic. */
export interface SharpeConfig {
  /** Slots of tape looked at for an entry signal. */
  lookbackSlots: number;
  /** Slots a curve must be old before it may be bought. */
  minAgeSlots: number;
  /** Net SOL (buys minus sells) the lookback window must show. */
  minNetInflowSol: number;
  /** Buy trades the window must contain. */
  minBuyTrades: number;
  /** Distinct wallets buying in the window. */
  minDistinctBuyers: number;
  /** Price rise over the window, lower and upper bound. */
  minRise: number;
  maxRise: number;
  /** Newer-half net inflow must be at least this share of the older half. */
  accelFloor: number;
  /** Current price must sit at least this close to the window high. */
  nearHighShare: number;
  /** No single buyer may supply more than this share of window buy SOL. */
  maxTopBuyerShare: number;
  /** Real SOL reserve bounds at entry. */
  minReserveSol: number;
  maxReserveSol: number;
  /** First buy into a fresh position, in SOL. */
  firstBuySol: number;
  /** Each pyramid add, in SOL. */
  addBuySol: number;
  /** Most SOL ever put into one mint. */
  maxPerMintSol: number;
  /** Smallest buy worth sending, in SOL. */
  minBuySol: number;
  /** Slippage allowed on buys, in bps. */
  buySlippageBps: number;
  /** Sell everything when value falls this far below cost. */
  stopLoss: number;
  /** Trailing stop, armed once the position is up this much. */
  trailArm: number;
  trailGiveback: number;
  /** Exit when net flow over the fade window drops below this (SOL). */
  fadeWindowSlots: number;
  fadeNetSol: number;
  /** One recorded sell this big ends the position. */
  whaleSellSol: number;
  /** Longest hold in slots, unless the position is comfortably up. */
  maxHoldSlots: number;
  holdIfUp: number;
  /** Slots to wait after an exit before the same mint may be entered again. */
  reentryCooldownSlots: number;
  /** Most entries per mint over the whole run. */
  maxEntriesPerMint: number;
  /** Most SOL of cost held across all positions at once. */
  maxTotalExposureSol: number;
  /** Guardrail pacing: how many coins / fills the run should reach by paceHorizonSecs. */
  paceCoins: number;
  paceFills: number;
  paceHorizonSecs: number;
  /** Probe round-trip size, in SOL. */
  probeSol: number;
  /** Most probe positions open at once. */
  maxProbes: number;
}

export const DEFAULT_CONFIG: SharpeConfig = {
  lookbackSlots: 48,
  minAgeSlots: 600,
  minNetInflowSol: 2.0,
  minBuyTrades: 6,
  minDistinctBuyers: 7,
  minRise: 0.08,
  maxRise: 1.0,
  accelFloor: 1.0,
  nearHighShare: 0.95,
  maxTopBuyerShare: 0.5,
  minReserveSol: 2,
  maxReserveSol: 70,
  firstBuySol: 0.05,
  addBuySol: 0.08,
  maxPerMintSol: 0.05,
  minBuySol: 0.01,
  buySlippageBps: 1500,
  stopLoss: 0.08,
  trailArm: 0.06,
  trailGiveback: 0.15,
  fadeWindowSlots: 24,
  fadeNetSol: -0.8,
  whaleSellSol: 8,
  maxHoldSlots: 900,
  holdIfUp: 0.1,
  reentryCooldownSlots: 200,
  maxEntriesPerMint: 2,
  maxTotalExposureSol: 3.5,
  paceCoins: 30,
  paceFills: 240,
  paceHorizonSecs: 21_600,
  probeSol: 0.02,
  maxProbes: 2,
};

const LAMPORTS_PER_SOL = 1e9;
/** Bonding-curve fee taken on the way out (1.25%). */
const CURVE_FEE = 0.0125;

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  wallet: string;
  price: number;
}

interface CoinTape {
  bornSlot: number | null;
  trades: TapeTrade[];
  entriesUsed: number;
  lastExitSlot: number;
}

interface OpenPosition {
  openedSlot: number;
  /** Best estimated close value seen so far, in SOL. */
  bestValueSol: number;
  /** SOL spent on buys for this mint, fees included. */
  spentSol: number;
  /** A sell is already decided for this mint. */
  leaving: boolean;
  /** At least one buy of this position has filled. */
  landed: boolean;
  /** Price at which the last buy was decided. */
  lastBuyPrice: number;
  /** Estimated close value at the latest batch, in SOL. */
  valueSol: number;
}

function newTape(): CoinTape {
  return { bornSlot: null, trades: [], entriesUsed: 0, lastExitSlot: -1e12 };
}

/** Price of one token in SOL from virtual reserves. */
function priceOf(vQuote: number, vToken: number): number {
  return vToken > 0 ? vQuote / vToken : 0;
}

/** Net SOL flowing into a tape over the last `span` slots ending at `now`. */
function netFlow(tape: CoinTape, now: number, span: number): number {
  let net = 0;
  for (let i = tape.trades.length - 1; i >= 0; i--) {
    const t = tape.trades[i]!;
    if (t.slot <= now - span) break;
    net += t.isBuy ? t.sol : -t.sol;
  }
  return net;
}

/** Decide whether a tape earns a first buy right now. */
function entryOk(cfg: SharpeConfig, tape: CoinTape, now: number, reserveSol: number): boolean {
  if (reserveSol < cfg.minReserveSol || reserveSol > cfg.maxReserveSol) return false;
  if (tape.bornSlot === null || now - tape.bornSlot < cfg.minAgeSlots) return false;
  const from = now - cfg.lookbackSlots;
  const half = now - cfg.lookbackSlots / 2;
  let buySol = 0;
  let sellSol = 0;
  let buyTrades = 0;
  let netOld = 0;
  let netNew = 0;
  let openPrice = -1;
  let high = 0;
  let close = 0;
  const perWallet = new Map<string, number>();
  for (const t of tape.trades) {
    if (t.slot <= from) {
      openPrice = t.price;
      continue;
    }
    if (openPrice < 0) openPrice = t.price;
    const signed = t.isBuy ? t.sol : -t.sol;
    if (t.slot <= half) netOld += signed;
    else netNew += signed;
    if (t.isBuy) {
      buySol += t.sol;
      buyTrades++;
      perWallet.set(t.wallet, (perWallet.get(t.wallet) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
    }
    if (t.price > high) high = t.price;
    close = t.price;
  }
  if (buyTrades < cfg.minBuyTrades || perWallet.size < cfg.minDistinctBuyers) return false;
  if (buySol - sellSol < cfg.minNetInflowSol) return false;
  if (openPrice <= 0 || close <= 0) return false;
  const rise = close / openPrice - 1;
  if (rise < cfg.minRise || rise > cfg.maxRise) return false;
  if (close < high * cfg.nearHighShare) return false;
  if (netNew <= 0 || netNew < cfg.accelFloor * netOld) return false;
  let biggest = 0;
  for (const v of perWallet.values()) if (v > biggest) biggest = v;
  if (biggest > cfg.maxTopBuyerShare * buySol) return false;
  return true;
}

export function createSharpeBot(cfg: SharpeConfig = DEFAULT_CONFIG): Bot {
  const tapes = new Map<Pubkey, CoinTape>();
  const open = new Map<Pubkey, OpenPosition>();
  /** Probe mints: true once the probe buy landed and the sell is due. */
  const probes = new Map<Pubkey, boolean>();
  let ownFills = 0;
  const ownCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  const keepSlots = cfg.lookbackSlots + 8;

  const tapeFor = (mint: Pubkey): CoinTape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = newTape();
      tapes.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const whaleSells = new Set<Pubkey>();
      const touched = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          ownFills++;
          ownCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeFor(e.mint).bornSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const tape = tapeFor(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS_PER_SOL;
          tape.trades.push({
            slot: e.slot,
            isBuy: e.is_buy,
            sol,
            wallet: e.user,
            price: priceOf(Number(e.virtual_quote_reserves), Number(e.virtual_token_reserves)),
          });
          touched.add(e.mint);
          if (!e.is_buy && sol >= cfg.whaleSellSol) whaleSells.add(e.mint);
        }
      }
      for (const mint of touched) {
        const tape = tapes.get(mint)!;
        let drop = 0;
        while (drop < tape.trades.length && tape.trades[drop]!.slot <= now - keepSlots) drop++;
        if (drop > 0) tape.trades.splice(0, drop);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingMints = new Set<Pubkey>();
      for (const p of state.pending.values()) pendingMints.add(p.order.mint);

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;

      /** Estimated SOL received for selling `tokens` of `mint` right now. */
      const closeValue = (mint: Pubkey, tokens: bigint): number => {
        const mark = marks.get(mint);
        const curve = state.curves.get(mint);
        const vq = mark ? Number(mark.virtual_quote_reserves) : Number(curve?.virtual_quote_reserves ?? 0n);
        const vt = mark ? Number(mark.virtual_token_reserves) : Number(curve?.virtual_token_reserves ?? 0n);
        const n = Number(tokens);
        if (vt <= 0 || n <= 0) return 0;
        return ((n * vq) / (vt + n) / LAMPORTS_PER_SOL) * (1 - CURVE_FEE) - txSol;
      };

      // 1. Exits first: stops, trailing stops, fade-outs, whale sells, stale holds.
      for (const [mint, pos] of open) {
        const holding = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (holding === undefined) {
          if (!pendingMints.has(mint)) {
            open.delete(mint);
            const tape = tapeFor(mint);
            if (pos.landed) tape.lastExitSlot = now;
            else tape.entriesUsed--;
          }
          continue;
        }
        pos.landed = true;
        if (curve === undefined || curve.complete) continue;
        const costSol = Number(holding.cost_lamports) / LAMPORTS_PER_SOL;
        const value = closeValue(mint, holding.token_amount);
        if (value > pos.bestValueSol) pos.bestValueSol = value;
        pos.valueSol = value;
        const tape = tapeFor(mint);
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        const nearComplete = reserveSol >= cfg.maxReserveSol;
        let leave = pos.leaving;
        if (!leave && value < costSol * (1 - cfg.stopLoss)) leave = true;
        if (!leave && !nearComplete && pos.bestValueSol >= costSol * (1 + cfg.trailArm)) {
          if (value < pos.bestValueSol * (1 - cfg.trailGiveback)) leave = true;
        }
        if (!leave && !nearComplete && netFlow(tape, now, cfg.fadeWindowSlots) < cfg.fadeNetSol) leave = true;
        if (!leave && !nearComplete && whaleSells.has(mint)) leave = true;
        if (!leave && now - pos.openedSlot > cfg.maxHoldSlots && value < costSol * (1 + cfg.holdIfUp)) leave = true;
        if (!leave) continue;
        pos.leaving = true;
        let sellFlying = false;
        for (const p of state.pending.values()) {
          if (p.order.mint === mint && p.order.side === 'sell') sellFlying = true;
        }
        if (sellFlying) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
      }

      // 2. Probe sells: a probe is sold whole as soon as its buy has landed.
      // The flag only records that a sell was already sent; the pending-order
      // check above is what stops a second sell going out.
      for (const [mint, _sent] of probes) {
        const holding = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (holding === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
        probes.set(mint, true);
      }

      // 3. Entries and pyramid adds, in the order the batch touched the mints.
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposureSol = 0;
      for (const [mint, pos] of open) {
        exposureSol += Math.max(pos.spentSol, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS_PER_SOL);
      }
      for (const mint of touched) {
        if (orders.length >= orderCap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingMints.has(mint) || probes.has(mint)) continue;
        const tape = tapes.get(mint)!;
        const pos = open.get(mint);
        const price = priceOf(Number(curve.virtual_quote_reserves), Number(curve.virtual_token_reserves));
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        let wantSol: number;
        if (pos === undefined) {
          if (slotsFree <= 0) continue;
          if (tape.entriesUsed >= cfg.maxEntriesPerMint) continue;
          if (now - tape.lastExitSlot < cfg.reentryCooldownSlots) continue;
          if (!entryOk(cfg, tape, now, reserveSol)) continue;
          wantSol = cfg.firstBuySol;
        } else {
          // Pyramid only into strength: price stepped up since the last buy,
          // the position is not underwater, and inflow is still positive.
          if (pos.leaving || !pos.landed) continue;
          if (pos.spentSol >= cfg.maxPerMintSol - cfg.minBuySol) continue;
          const holding = state.positions.get(mint);
          if (holding === undefined) continue;
          const costSol = Number(holding.cost_lamports) / LAMPORTS_PER_SOL;
          if (price < pos.lastBuyPrice * 1.02) continue;
          if (pos.valueSol < costSol) continue;
          if (netFlow(tape, now, cfg.lookbackSlots) < cfg.minNetInflowSol) continue;
          if (reserveSol > cfg.maxReserveSol) continue;
          wantSol = Math.min(cfg.addBuySol, cfg.maxPerMintSol - pos.spentSol);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS_PER_SOL;
        let amount = Math.min(capSol, wantSol, cfg.maxTotalExposureSol - exposureSol);
        if (amount > freeSol - txSol) amount = freeSol - txSol;
        if (amount < cfg.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
          max_slippage_bps: cfg.buySlippageBps,
        });
        freeSol -= amount + txSol;
        exposureSol += amount;
        if (pos === undefined) {
          open.set(mint, {
            openedSlot: now,
            bestValueSol: 0,
            spentSol: amount,
            leaving: false,
            landed: false,
            lastBuyPrice: price,
            valueSol: 0,
          });
          tape.entriesUsed++;
          slotsFree--;
        } else {
          pos.spentSol += amount;
          pos.lastBuyPrice = price;
        }
      }

      // 4. Guardrail pacing: when fills or coins lag the pace, open a tiny probe
      // round trip on a liquid curve and sell it as soon as it lands.
      if (probes.size < cfg.maxProbes && slotsFree > 0 && firstBlockTime !== null && lastBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / cfg.paceHorizonSecs);
        const coinsBehind = ownCoins.size < Math.ceil(cfg.paceCoins * pace);
        const fillsBehind = ownFills < Math.ceil(cfg.paceFills * pace);
        if (coinsBehind || fillsBehind) {
          const minReserve = (cfg.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of touched) {
            if (orders.length >= orderCap || probes.size >= cfg.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
            if (coinsBehind && !fillsBehind && ownCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL < minReserve * 1.5) continue;
            if (freeSol < cfg.probeSol + 2 * txSol) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(cfg.probeSol * LAMPORTS_PER_SOL)),
              max_slippage_bps: cfg.buySlippageBps,
            });
            probes.set(mint, false);
            freeSol -= cfg.probeSol + txSol;
          }
        }
      }
      return orders;
    },
  };
}
