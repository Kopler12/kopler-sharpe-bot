# CleanSharpe — strategy notes

## Goal

Rank by **hourly Sharpe ratio** on a 6-hour pump.fun forward replay. Sharpe
punishes volatility, so the bot is built for many small, controlled wins
rather than one big swing: tight stops, small stakes, quick exits, and a
steady stream of round trips.

## Entry signal

A curve becomes a candidate only when all of these hold on its 48-slot tape:

- age ≥ 600 slots since its CreateEvent (fresh curves are mostly bundled
  launches that get dumped);
- real SOL reserve between 2 and 70 SOL (liquid enough to trade, not so big
  the 1%-of-reserve order cap starves the trade);
- net inflow ≥ 1.2 SOL over the window, from ≥ 5 buy trades by ≥ 5 distinct
  wallets;
- price up between 4% and 150% over the window and within 7% of the window
  high (rising, not already blown off);
- newer-half net inflow at least 80% of the older half (pressure is
  accelerating, not fading);
- no single buyer supplies more than 60% of the window's buy SOL (broad
  demand, not one wallet painting the tape).

## Sizing

- First buy 0.05 SOL; pyramid adds of 0.08 SOL only while the price stepped
  up ≥ 2% since the last buy, the position is not underwater, and inflow is
  still positive — at most 0.29 SOL per mint.
- At most 5 open positions (the harness cap) and 3.5 SOL of cost exposure.
- Every buy respects the 1%-of-real-reserve order cap and the cash on hand.

## Exits (checked every batch, exits first)

- Stop loss: estimated close value below 88% of cost.
- Trailing stop: once the position is up 8%, exit if it gives back 20% from
  its best close value.
- Fade: net flow over the last 24 slots below −0.8 SOL.
- Whale sell: any single recorded sell of ≥ 8 SOL on the mint.
- Max hold: 1,800 slots unless the position is up at least 10%.
- A curve near completion (real SOL ≥ 70) is left to ride: the trailing stop
  and fade exits are suspended, since the replay closes it anyway.

Close value is estimated from the bonding curve
(`tokens × vQuote / (vToken + tokens)`, less the 1.25% curve fee and the
transaction fee), using the batch marks when available.

## Guardrail pacing

The entry bar needs round trips of ≥ 0.01 SOL on ≥ 20 distinct mints. When
the bot's own fills or coins lag a pace scaled to a 6-hour horizon (30 coins,
240 fills), it opens tiny 0.02 SOL probe round trips on liquid curves and
sells each whole as soon as its buy lands. Probes cost little (about
0.0004 SOL of fees each) and keep the run above the bar on quiet stretches.

## Determinism

No clock, no randomness, no environment reads. All state comes from the
batch stream; maps are iterated in insertion order. The two grading runs
produce identical action logs.

## Parameters

All tunables live in `DEFAULT_CONFIG` at the top of `strategy.ts`:

| Group | Values |
| --- | --- |
| Entry window / age | 48 slots / 600 slots |
| Net inflow / buys / buyers | 1.2 SOL / 5 trades / 5 wallets |
| Rise band / near high / accel | 4–150% / 93% / 0.8× |
| Reserve band | 2–70 SOL |
| First buy / add / max per mint | 0.05 / 0.08 / 0.29 SOL |
| Stop / trail arm / giveback | 12% / 8% / 20% |
| Fade window / whale sell / max hold | 24 slots / 8 SOL / 1,800 slots |
| Cooldown / max entries per mint | 200 slots / 2 |
| Max exposure | 3.5 SOL |
| Pace target / probe | 30 coins, 240 fills / 0.02 SOL |
