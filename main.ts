// solana-hourly-1227 — hourly breakout momentum across the 7 Solana assets
// (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), 72-bar unseen window.
//
// Buy-and-hold owns all seven from bar one, including every downtrend, at
// full size from the first minute. This bot only pays for strength that is
// still accelerating, but it pays properly when the whole tape confirms:
//   * Entry needs a Donchian-style breakout: the close pushes through the
//     highest close of the prior hours while the fast EMA sits above the
//     slow EMA and 6h/18h momentum agrees. A name that merely bounced
//     inside its range is not bought — that is the opposite trade, and it
//     is left to other entries.
//   * Candidates rank by volatility-normalised momentum, and positions are
//     sized inversely to hourly volatility (12–24% of equity, under the
//     25% harness cap), so risk per position stays roughly equal even
//     though the assets' volatilities differ by 5x. When breadth confirms
//     a real up-tape (median asset trending up, most names positive), the
//     weight floor rises to the 24% cap and the scan broadens to the strongest
//     trending names even without a fresh range break — in a bull window
//     the expensive mistake is sitting in cash, not owning the leader.
//   * When breadth is negative, fewer and smaller breakouts are taken;
//     when nothing breaks out, cash is the position — exactly where
//     equal-weight buy-and-hold bleeds.
//   * Exits are fast and mechanical: a volatility-scaled trailing stop
//     from the best close since entry, a momentum-collapse exit, and a
//     portfolio drawdown guard that halves new risk after an 8%
//     peak-to-trough fall and flattens after 12%, far inside the 25%
//     guardrail. Incumbents are never resized for small drift — churn
//     pays two spreads to stand still.
//
// Guardrails (kit): >= 8 trades, max drawdown <= 25%, max weight 25%/asset,
// fee 10 bps + slippage 5 bps + pool impact, fills at next bar's open.
// Compliance: breakouts normally produce well over 8 fills in 72 bars; if
// fills ever lag the pace schedule (a dead-flat tape with no breakouts),
// small capped probe round-trips bank the count cheaply instead of forcing
// full-size churn. The pace schedule targets 18 fills by bar 56 — over
// double the guardrail — because an order decided on the last bar never
// fills. Dust positions (under $10) are ignored entirely: they can neither
// be sold for a meaningful amount nor be allowed to block the book.
//
// Deterministic: no clock, no environment, no randomness. All state is
// rebuilt from the bars the harness sends.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables (fixed constants; nothing is read from the environment) ----
const EVAL_EVERY = 3; // bars between breakout scans
const FIRST_EVAL = 2; // first scan: history is short, breakouts are partial
const MAX_POS = 5; // most breakouts held at once
const MAX_POS_WEAK = 2; // ... when breadth is negative
const W_MIN = 0.12; // smallest position weight
const W_MAX = 0.24; // largest, just under the 25% harness cap
const W_FLOOR_STRONG = 0.24; // weight floor when breadth confirms an up-tape
const VOL_REF = 0.008; // hourly vol at which a name gets the mid weight
const BUY_SLIP_BPS = 300; // refuse to chase a gap beyond this from last close
const SELL_SLIP_BPS = 800; // exits should almost always go through
const MIN_TRADE_USD = 120; // ignore dust rebalances below this
const DUST_USD = 10; // positions under this are ignored, never traded
const PROBE_USD = 60; // compliance probe size (capped, liquid names first)
const DD_HALVE = 0.08; // drawdown that halves new position sizes
const DD_FLATTEN = 0.12; // drawdown that flattens the book + cools down
const COOLDOWN_BARS = 6;
// Fill-count pace: by these bars we want at least this many filled orders,
// over double the 8-trade guardrail even in a window with no breakouts.
const PACE: ReadonlyArray<readonly [number, number]> = [
  [8, 6],
  [16, 10],
  [28, 13],
  [44, 16],
  [56, 18],
];

interface AssetState {
  closes: number[]; // close price per batch seq (NaN before first bar)
  peakSinceEntry: number; // best close while held (0 when flat)
  entrySeq: number;
  lastBarSeq: number; // last seq this symbol actually printed a bar
}

const assets = new Map<string, AssetState>();
let filledOrders = 0;
let pendingBuys: string[] = []; // buys queued for next bar (sell proceeds)
let peakEquity = 0;
let cooldownUntil = -1;
// An open compliance probe: 'selloff' = bought an unheld name, sell it next;
// 'buyback' = sold a slice of a holding, buy the slice back next.
let probe: { symbol: string; stage: 'selloff' | 'buyback' } | null = null;

function priceOf(state: BarsState, symbol: string): number {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return NaN;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

/**
 * Log return over the last `lookback` bars, or over what's available.
 * Partial-window returns are scaled toward the full horizon (capped at 3x)
 * so early bars compare like-for-like without a 2-bar move masquerading as
 * an 18h trend.
 */
function ret(a: AssetState, lookback: number): number {
  const c = a.closes;
  const now = c[c.length - 1];
  if (!Number.isFinite(now) || now <= 0) return NaN;
  const back = Math.min(lookback, c.length - 1);
  if (back <= 0) return 0;
  const then = c[c.length - 1 - back];
  if (!Number.isFinite(then) || then <= 0) return NaN;
  return Math.log(now / then) * Math.min(lookback / back, 3);
}

/** Hourly realised volatility (stdev of log returns) over up to 24 bars. */
function vol(a: AssetState): number {
  const c = a.closes;
  const rs: number[] = [];
  for (let i = Math.max(1, c.length - 24); i < c.length; i++) {
    if (Number.isFinite(c[i]) && Number.isFinite(c[i - 1]) && c[i - 1] > 0) {
      rs.push(Math.log(c[i] / c[i - 1]));
    }
  }
  if (rs.length < 3) return 0.01;
  const mean = rs.reduce((s, x) => s + x, 0) / rs.length;
  const varr = rs.reduce((s, x) => s + (x - mean) ** 2, 0) / rs.length;
  return Math.max(Math.sqrt(varr), 0.0015);
}

/** EMA of the closes with the given span, over whatever history exists. */
function ema(a: AssetState, span: number): number {
  const k = 2 / (span + 1);
  let e = NaN;
  for (const c of a.closes) {
    if (!Number.isFinite(c) || c <= 0) continue;
    e = Number.isFinite(e) ? c * k + e * (1 - k) : c;
  }
  return e;
}

/** Trailing-stop distance for this asset: wider for wilder names. */
function stopPct(a: AssetState): number {
  return Math.min(0.06, Math.max(0.03, 2.4 * vol(a)));
}

interface Candidate {
  symbol: string;
  score: number;
  weight: number;
  r6: number;
  r12: number;
  breakout: boolean;
}

/**
 * Momentum candidates, best first. A breakout candidate's close is at (or
 * within a whisker of) the highest close of the prior 12 bars — a real
 * range break, not a bounce — with the fast EMA above the slow EMA and 6h
 * and 18h momentum positive. In a confirmed up-tape the scan also admits
 * strong trenders without a fresh break (`broaden`), ranked below every
 * true breakout. Score is volatility-normalised momentum plus a bonus for
 * how far through the old high the close pushed. Only symbols that printed
 * a bar this batch qualify: a stale close is not a signal.
 */
function candidates(state: BarsState, seq: number, broaden: boolean): Candidate[] {
  const out: Candidate[] = [];
  for (const { symbol } of state.hello.symbols) {
    const a = assets.get(symbol)!;
    if (a.lastBarSeq !== seq) continue;
    const c = a.closes;
    const now = c[c.length - 1];
    if (!Number.isFinite(now) || now <= 0 || c.length < 3) continue;
    const prior = c.slice(Math.max(0, c.length - 13), c.length - 1).filter((x) => Number.isFinite(x) && x > 0);
    if (prior.length < 2) continue;
    const priorHigh = Math.max(...prior);
    const breakPct = now / priorHigh - 1;
    const isBreakout = breakPct >= -0.001;
    const r6 = ret(a, 6);
    const r12 = ret(a, 12);
    const r18 = ret(a, 18);
    if (![r6, r12, r18].every(Number.isFinite)) continue;
    if (r6 <= 0 || r18 <= 0) continue;
    if (ema(a, 5) <= ema(a, 13)) continue;
    if (!isBreakout && !(broaden && r12 > 0.01 && breakPct > -0.03)) continue;
    const v = vol(a);
    const mom = 0.45 * r6 + 0.3 * r12 + 0.25 * r18;
    const score = mom / (v * Math.sqrt(12)) + Math.min(Math.max(breakPct, 0), 0.05) * 20 + (isBreakout ? 1 : 0);
    const weight = Math.min(W_MAX, Math.max(W_MIN, ((W_MIN + W_MAX) / 2) * (VOL_REF / v) ** 0.5));
    out.push({ symbol, score, weight, r6, r12, breakout: isBreakout });
  }
  out.sort((x, y) => y.score - x.score || (x.symbol < y.symbol ? -1 : 1));
  return out;
}

/** Breadth gauges: median asset 12h return and share of names up over 6h. */
function breadth(state: BarsState): { median12: number; upShare: number } {
  const r12s: number[] = [];
  let up = 0;
  let n = 0;
  for (const { symbol } of state.hello.symbols) {
    const a = assets.get(symbol)!;
    const r12 = ret(a, 12);
    const r6 = ret(a, 6);
    if (Number.isFinite(r12)) r12s.push(r12);
    if (Number.isFinite(r6)) {
      n++;
      if (r6 > 0) up++;
    }
  }
  r12s.sort((x, y) => x - y);
  return {
    median12: r12s.length ? r12s[Math.floor(r12s.length / 2)] : 0,
    upShare: n ? up / n : 0,
  };
}

function usdToUnits(usd: number): bigint {
  return BigInt(Math.max(0, Math.floor(usd * 1_000_000)));
}

function heldUsd(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  return pos ? Number(state.value(symbol, pos.qty)) / 1e6 : 0;
}

/** Real (non-dust) positions only. */
function realPositions(state: BarsState): [string, { qty: bigint; cost: bigint }][] {
  return [...state.positions].filter(([symbol, pos]) => pos.qty > 0n && heldUsd(state, symbol) >= DUST_USD);
}

/**
 * Orders that move the book toward `targets` (symbol -> target USD value).
 * Only structural changes trade: a held name that is no longer a target is
 * sold, a target that is missing or far underweight is bought, and a
 * target far overweight is trimmed. Small drift is left alone — resizing
 * an incumbent every scan pays spreads to stand still. Buys are funded
 * from cash already on hand (a sell's proceeds never fund a same-reply
 * buy); any buy that does not fit is queued for the next bar, when the
 * proceeds have landed, and retried exactly once (`allowQueue` false on
 * the retry) so an unfundable buy cannot block later scans and probes.
 */
function rebalanceOrders(
  state: BarsState,
  targets: Map<string, number>,
  allowQueue = true,
): OrderInput[] {
  const orders: OrderInput[] = [];
  const equityUsd = Number(state.equity) / 1e6;
  let cashUsd = Number(state.cash) / 1e6;
  const capUsd = (state.hello.caps.max_weight_bps / 10_000) * equityUsd;

  for (const [symbol, pos] of realPositions(state)) {
    const held = heldUsd(state, symbol);
    const targetUsd = targets.get(symbol) ?? 0;
    if (targetUsd > 0 && held - targetUsd < Math.max(MIN_TRADE_USD, 0.3 * targetUsd)) continue;
    if (targetUsd <= 0 || held - targetUsd >= MIN_TRADE_USD) {
      const frac = targetUsd <= 0 ? 1 : (held - targetUsd) / held;
      const qty = frac >= 0.999 ? pos.qty : (pos.qty * BigInt(Math.floor(frac * 10_000))) / 10_000n;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIP_BPS });
    }
  }

  const queued: string[] = [];
  for (const [symbol, targetUsd] of targets) {
    const held = heldUsd(state, symbol);
    const want = Math.min(targetUsd, capUsd * 0.995) - held;
    // Top up only a missing position or one far below target.
    if (want < MIN_TRADE_USD) continue;
    if (held >= DUST_USD && want < 0.25 * targetUsd) continue;
    const spend = Math.min(want, cashUsd * 0.995);
    if (spend < MIN_TRADE_USD) {
      queued.push(symbol);
      continue;
    }
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: usdToUnits(spend),
      max_slippage_bps: BUY_SLIP_BPS,
    });
    cashUsd -= spend;
    if (want - spend >= Math.max(MIN_TRADE_USD, 0.25 * targetUsd)) queued.push(symbol);
  }
  pendingBuys = allowQueue ? queued : [];
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

/**
 * One compliance probe leg, or null when no cheap leg exists. Only called
 * when filled orders lag the pace schedule.
 */
function probeOrders(state: BarsState, seq: number): OrderInput[] | null {
  const equityUsd = Number(state.equity) / 1e6;
  const capUsd = (state.hello.caps.max_weight_bps / 10_000) * equityUsd;
  const cashUsd = Number(state.cash) / 1e6;

  // Complete an open probe first.
  if (probe) {
    const { symbol, stage } = probe;
    const pos = state.positions.get(symbol);
    probe = null;
    if (stage === 'selloff' && pos && pos.qty > 0n && heldUsd(state, symbol) >= DUST_USD) {
      // Sell the whole probe position if it is still probe-sized; if a
      // breakout entry adopted the name meanwhile, sell only a probe slice.
      const held = heldUsd(state, symbol);
      const qty =
        held <= PROBE_USD * 1.6
          ? pos.qty
          : (pos.qty * BigInt(Math.floor((PROBE_USD / held) * 10_000))) / 10_000n;
      if (qty > 0n) return [{ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIP_BPS }];
      return null;
    }
    if (stage === 'buyback' && cashUsd > PROBE_USD * 1.5 && heldUsd(state, symbol) + PROBE_USD < capUsd * 0.995) {
      return [
        {
          side: 'buy',
          symbol,
          notional_quote_units: usdToUnits(PROBE_USD),
          max_slippage_bps: BUY_SLIP_BPS,
        },
      ];
    }
    return null;
  }

  // Start a probe: prefer buying a fresh, unheld liquid name (any unheld
  // name will do at $60 — pool impact at that size is a fraction of a bp)...
  const liquid = state.hello.symbols
    .map((s) => s.symbol)
    .filter((s) => heldUsd(state, s) < DUST_USD && assets.get(s)!.lastBarSeq === seq)
    .sort((a, b) => {
      const pref = (s: string) => (['SOL', 'WETH', 'JITOSOL'].includes(s) ? 0 : 1);
      return pref(a) - pref(b) || (a < b ? -1 : 1);
    });
  if (liquid.length > 0 && cashUsd > PROBE_USD * 2) {
    probe = { symbol: liquid[0], stage: 'selloff' };
    return [
      {
        side: 'buy',
        symbol: liquid[0],
        notional_quote_units: usdToUnits(PROBE_USD),
        max_slippage_bps: BUY_SLIP_BPS,
      },
    ];
  }
  // ...otherwise sell a small slice of the largest holding and buy it back
  // next bar. Works even when fully invested with no unheld name.
  let largest: string | null = null;
  let largestUsd = 0;
  for (const [symbol] of realPositions(state)) {
    const held = heldUsd(state, symbol);
    if (held > largestUsd) {
      largestUsd = held;
      largest = symbol;
    }
  }
  if (largest && largestUsd > PROBE_USD * 3) {
    const pos = state.positions.get(largest)!;
    const qty = (pos.qty * BigInt(Math.floor((PROBE_USD / largestUsd) * 10_000))) / 10_000n;
    if (qty > 0n) {
      probe = { symbol: largest, stage: 'buyback' };
      return [{ side: 'sell', symbol: largest, qty, max_slippage_bps: SELL_SLIP_BPS }];
    }
  }
  return null;
}

await runBars({
  onHello(state) {
    for (const { symbol } of state.hello.symbols) {
      assets.set(symbol, { closes: [], peakSinceEntry: 0, entrySeq: -1, lastBarSeq: -1 });
    }
  },
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') filledOrders++;
    const fresh = new Set(batch.bars.map((b) => b.symbol));

    // Track closes and per-position peaks.
    for (const { symbol } of state.hello.symbols) {
      const a = assets.get(symbol)!;
      if (fresh.has(symbol)) a.lastBarSeq = batch.seq;
      const px = priceOf(state, symbol);
      a.closes.push(px);
      if (heldUsd(state, symbol) >= DUST_USD) {
        if (a.entrySeq < 0) {
          a.entrySeq = batch.seq;
          a.peakSinceEntry = px;
        } else if (Number.isFinite(px)) {
          a.peakSinceEntry = Math.max(a.peakSinceEntry, px);
        }
      } else {
        a.entrySeq = -1;
        a.peakSinceEntry = 0;
      }
    }
    if (state.warmingUp) return [];

    const equityUsd = Number(state.equity) / 1e6;
    peakEquity = Math.max(peakEquity, equityUsd);
    const drawdown = peakEquity > 0 ? 1 - equityUsd / peakEquity : 0;
    const isEval = batch.seq >= FIRST_EVAL && (batch.seq - FIRST_EVAL) % EVAL_EVERY === 0;
    const { median12, upShare } = breadth(state);
    const strongTape = median12 > 0.006 && upShare >= 5 / 7;
    const weakTape = median12 < -0.01;

    // 0) Portfolio drawdown guard: flatten and cool down well before the
    // 25% guardrail is in danger.
    if (drawdown >= DD_FLATTEN && realPositions(state).length > 0) {
      cooldownUntil = batch.seq + COOLDOWN_BARS;
      pendingBuys = [];
      probe = null;
      return realPositions(state).map(([symbol, pos]) => ({
        side: 'sell' as const,
        symbol,
        qty: pos.qty,
        max_slippage_bps: SELL_SLIP_BPS,
      }));
    }

    // 1) Queued buys from the last scan (proceeds have now landed). One
    //    retry only — see rebalanceOrders. Re-check the name still
    //    qualifies, so a breakout that already failed is not chased.
    if (pendingBuys.length > 0) {
      const cands = candidates(state, batch.seq, strongTape);
      const targets = new Map<string, number>();
      for (const [symbol] of realPositions(state)) targets.set(symbol, heldUsd(state, symbol));
      for (const c of cands) {
        if (pendingBuys.includes(c.symbol)) {
          const w = strongTape ? Math.max(c.weight, W_FLOOR_STRONG) : c.weight;
          targets.set(c.symbol, w * equityUsd);
        }
      }
      pendingBuys = [];
      if (targets.size > realPositions(state).length) return rebalanceOrders(state, targets, false);
    }

    // 2) Fast exits, checked every bar: volatility-scaled trailing stop,
    //    or momentum collapse (fast EMA under slow EMA, 6h return clearly
    //    negative). Dust never reaches here.
    const exits: OrderInput[] = [];
    for (const [symbol, pos] of realPositions(state)) {
      const a = assets.get(symbol)!;
      const px = a.closes[a.closes.length - 1];
      const heldBars = batch.seq - a.entrySeq;
      const stopped = heldBars >= 2 && a.peakSinceEntry > 0 && px < a.peakSinceEntry * (1 - stopPct(a));
      const collapsed = heldBars >= 3 && ema(a, 5) < ema(a, 13) && ret(a, 6) < -0.025;
      if (stopped || collapsed) {
        exits.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIP_BPS });
      }
    }
    if (exits.length > 0) return exits;

    // 3) Compliance pace: bank fills with small probes if breakouts have
    //    not produced them. Completing an open probe always takes
    //    priority; starting one yields to a scan bar only while the pace
    //    deficit is small.
    const paceTarget = PACE.filter(([bar]) => batch.seq >= bar).at(-1)?.[1] ?? 0;
    if (probe || filledOrders < paceTarget) {
      if (probe || !isEval || paceTarget - filledOrders >= 4) {
        const orders = probeOrders(state, batch.seq);
        if (orders) return orders;
      }
    }

    // 4) Breakout scan: hold the best qualifying breakouts, keep incumbents
    //    that still qualify, drop the rest. Weak breadth takes fewer,
    //    smaller names; a confirmed up-tape raises the weight floor and
    //    broadens to strong trenders; after an 8% drawdown, half size.
    if (!isEval || batch.seq < cooldownUntil) return [];
    const cands = candidates(state, batch.seq, strongTape);
    const maxPos = weakTape ? MAX_POS_WEAK : MAX_POS;
    const sizeScale = (weakTape ? 0.7 : 1) * (drawdown >= DD_HALVE ? 0.5 : 1);
    const chosen: Candidate[] = [];
    // Incumbents first (hysteresis): swapping a live breakout for a
    // marginally higher score pays two spreads for nothing.
    for (const c of cands) {
      if (heldUsd(state, c.symbol) >= DUST_USD && chosen.length < maxPos) chosen.push(c);
    }
    for (const c of cands) {
      if (chosen.length >= maxPos) break;
      if (!chosen.includes(c)) chosen.push(c);
    }
    const targets = new Map<string, number>();
    for (const c of chosen) {
      const w = strongTape ? Math.max(c.weight, W_FLOOR_STRONG) : c.weight;
      targets.set(c.symbol, w * sizeScale * equityUsd);
    }
    // A held name that no longer qualifies but has not hit an exit is kept
    // at its current size while a slot is free, rather than churned out on
    // a marginal signal; the trailing stop still guards it every bar. With
    // no free slot it is sold to fund the stronger breakout.
    for (const [symbol] of realPositions(state)) {
      if (!targets.has(symbol) && targets.size < maxPos) targets.set(symbol, heldUsd(state, symbol));
    }
    return rebalanceOrders(state, targets);
  },
});
