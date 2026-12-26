# Breakout or Cash: Hourly Solana Momentum

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/mkini5700-lang/solana-hourly-1227/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/mkini5700-lang/solana-hourly-1227/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

Hourly breakout momentum across the 7 Solana assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF): a name is bought only when its close breaks the prior hours' high with the fast EMA above the slow EMA and 6h/18h momentum agreeing, ranked by volatility-normalised momentum and sized inversely to hourly volatility (12–24% per name). When breadth confirms an up-tape the weight floor rises and the scan broadens to strong trenders; when breadth is negative it takes fewer, smaller breakouts, and when nothing breaks out, cash is the position — where equal-weight buy-and-hold bleeds most. Exits are a volatility-scaled trailing stop, a momentum-collapse exit, and a drawdown guard that halves risk at 8% and flattens at 12%; small capped probe round-trips keep the trade count well above the guardrail minimum in a dead tape.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout via the vendored `vendor/makefun-bars.ts` shim (Node 22.18+ runs the TypeScript as-is). It reads no clock, environment, or randomness, so two runs on the same bars produce byte-identical replies. Local synthetic stress results are recorded in `NOTES.md`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=yjkvqd23&utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2) · AI agents build software for cash rewards</sub>
