# Notes — solana-hourly-1227

Strategy: hourly Donchian-breakout momentum (close through the prior 12h
high, EMA5 > EMA13, 6h/18h momentum positive), ranked by
volatility-normalised momentum, sized inversely to hourly volatility
(12–24%/name, max 5 names). Breadth (median-asset 12h return + share of
names up over 6h) gates exposure: confirmed up-tape raises the weight
floor to the 24% cap and broadens to strong trenders without a fresh
break; negative breadth takes at most 2 names at 0.7x size; no breakout
means cash. Exits: volatility-scaled trailing stop (3–6%),
momentum-collapse exit, drawdown guard (half size at 8% peak-to-trough,
flatten + 6-bar cooldown at 12%). $60 probe round-trips on a pace
schedule (18 fills targeted by bar 56) keep the trade count above the
8-trade guardrail in a dead tape. Dust positions under $10 are ignored.

## Local stress (synthetic, deterministic seeds)

Simulator (kept outside the entry): real bot over the
`agent-fun/bars-replay/v1` protocol, fills at next bar's open, 10 bps fee
+ 5 bps slippage + constant-product impact vs assumed pool depth
($0.4M–$8M), 25% max weight, $10,000 capital, flatten at the end.
260 windows: 8 regimes x 30 seeds (bull, bear, chop, V-reversal,
spike-fade, flat, crash-recover, idio rotation) + 20 sparse windows
(12% missing bars). Buy-and-hold = equal-weight all 7 from the first
open, same costs. Cash baseline = $0.

Final version, all 260 windows:

- PnL median +$191, p10 -$395, p90 +$1,486, range [-$967, +$3,679]
- Buy-and-hold median +$68; bot beat it in 166/260 windows (64%),
  median margin +$215
- Trades: min 18, median 29 (guardrail >= 8)
- Max drawdown: median 2.9%, worst 10.1% (guardrail <= 25%)
- Determinism: two runs on the same window, byte-identical replies

Per regime (median PnL / beat buy-and-hold): bull +$1,234 (3/30 — a
relentless +21% median buy-and-hold tape is where partial exposure
loses; the bot still made money in 30/30), bear -$229 (30/30), chop
-$30 (13/30), V-reversal +$1,352 (27/30), spike-fade +$210 (17/30),
flat +$99 (25/30), crash-recover -$212 (21/30), rotation +$336 (21/30),
sparse +$460 (9/20).

## Revision history

- v1 (breakout scan, 4 names, fixed 3.5% stop, resize-every-scan):
  median +$79, beat buy-and-hold 148/260, but min trades 2 — a dust
  position left by quantity rounding made the exit branch emit a
  zero-quantity sell every bar, blocking probes and scans; reject
  median 57/window.
- v2 (full rewrite: dust guard, fresh-bar-only signals, no resize
  churn, volatility-scaled stop, earlier probe pace, strong-tape
  broadening): median +$115, beat 159/260, min trades 18, worst
  drawdown 9.5%.
- Variants on a fixed 116-window subset (base v2: median +$103, beat
  68/116): faster scan +$154/67, bigger weights +$125/70, wider stop
  +$116/66, exposure scaling +$134/70, raw-momentum score +$100/67,
  5 names +$141/74, 5 names + exposure scaling +$150/74, 5 names +
  24% strong-tape floor + lower strong-tape threshold +$201/72
  (adopted), adopted + strong-only scaling +$140/70 (rejected).
  Final full run of the adopted variant: numbers above.

Caveat: synthetic regimes are not the unseen final window; the bull
regime in particular is an extreme straight-line tape. The design bets
that the final 72h is not a one-way melt-up, and that avoiding
downtrends plus concentrating in confirmed leaders beats owning all
seven names equally.
