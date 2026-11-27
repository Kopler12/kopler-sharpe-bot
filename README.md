# CleanSharpe — Pump.fun Sharpe Sprint Bot

[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![make.fun rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Kopler12/kopler-sharpe-bot/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![make.fun reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Kopler12/kopler-sharpe-bot/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A paper-trading bot for the [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) bounty on make.fun. One strategy program (`main.ts`, Node 22) trading paper money on a 6-hour pump.fun replay, ranked by **hourly Sharpe ratio** — steady, controlled gains beat one lucky moonshot.

## How it trades

- **Momentum entries, small size:** buys only mature curves (600+ slots old) showing broad, accelerating buy pressure — net inflow ≥ 1.2 SOL over 48 slots, ≥ 5 distinct buyers, price up 4–150% and sitting near its window high, with no single wallet dominating the flow.
- **Pyramid into strength:** first buy 0.05 SOL, then adds of 0.08 SOL only while the price keeps stepping up and the position is not underwater — max 0.29 SOL per mint, max 5 open positions, max 3.5 SOL total exposure.
- **Cut losers fast:** 12% stop loss, 20% trailing giveback once up 8%, fade-out when inflow turns negative, exit on a whale sell (≥ 8 SOL), and a max hold of 1,800 slots unless the position is up 10%.
- **Guardrail pacing:** tiny 0.02 SOL probe round trips keep the run above the minimum bar (≥ 20 distinct mints, round trips ≥ 0.01 SOL) even on quiet stretches.

Everything is deterministic — no clock, no randomness, no network — so the two grading runs agree byte for byte. See [STRATEGY.md](STRATEGY.md) for the full design and parameters.

## Run

```sh
node main.ts
```

The grader runs `node /bot/main.ts` with the SDK shim vendored in `vendor/`.

## Files

- `main.ts` — entrypoint; wires the strategy into the replay harness.
- `strategy.ts` — the CleanSharpe strategy (entries, exits, pyramiding, probes).
- `vendor/makefun-bot.ts` — the kit's replay SDK, vendored byte for byte.
- `STRATEGY.md` — design notes and parameter list.
- `LICENSE` — MIT.

## Bounty

- Competition: [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
- Guardrails: max 5 open positions · round trips ≥ 0.01 SOL on ≥ 20 distinct mints · max drawdown 50% · net PnL > 0 after fees.
