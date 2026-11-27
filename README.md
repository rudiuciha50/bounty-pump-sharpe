# bounty-pump-sharpe

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/rudiuciha50/bounty-pump-sharpe/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/rudiuciha50/bounty-pump-sharpe/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A pump.fun paper-trading bot tuned for the **Sharpe Sprint** bounty: places are scored on the hourly
Sharpe ratio of a 6-hour forward replay, so the bot is built for steady, controlled gains rather than
one lucky moonshot.

It rides deep survivors (coins with 400+ trade ticks of real flow), refuses curves already past ~60 SOL
of real reserve where the 2x target is out of reach, banks a +60% reserve gain instead of waiting for a
double, and recycles a position after 200 slots so the 20-distinct-mint guardrail is reachable inside the
5-position cap.

## Run it

```sh
node main.ts
```

The grader mounts this repository at `/bot` on Node 22 and feeds one `batch` per slot; the bot answers
each batch with at most one reply of `orders`. Paper money only.
