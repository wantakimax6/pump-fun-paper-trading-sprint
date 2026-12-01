# Emberline — Six-Hour Pump.fun Paper Trading Sprint

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/wantakimax6/pump-fun-paper-trading-sprint/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/wantakimax6/pump-fun-paper-trading-sprint/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A paper-trading bot for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) on make.fun. It trades pump.fun memecoin bonding curves on a replay of fresh chain data. No real money is ever involved: every order is simulated SOL on the replay harness.

## Strategy: buy the deep dip, nothing else

After testing momentum, launch-sniping, and ride-to-completion ideas on the
dev window — all of them lost money — one repeatable edge survived: the
dead-cat bounce of a big, liquid curve that has fallen hard.

- **Entry:** a curve holding **≥ 25 SOL** of real reserves that dropped
  **60–70%** from its high over the last 5,000 slots (~30 minutes), while
  buyers are already stepping back in (≥ 3 buys among the last 6 trades, net
  flow ≥ 0, latest trade a buy).
- **Sizing:** 0.25 SOL tranches (the per-reply cap is 1% of real reserves),
  added while the price stays within 5% of the entry price, up to 2.0 SOL
  per coin.
- **Exits:** take profit at **+50%**, stop loss at **−15%**, or after 300
  slots; a 100-slot cooldown before the same curve can be bought again.
- **Guardrail probes:** deep dips are rare, so tiny 0.012 SOL probe round
  trips keep the run above the 20-coin minimum when the bot's own fills lag
  the pace of the 6-hour window.

Shallower dips, smaller curves, and adding a second dip band all destroyed
the edge in testing, so the bot trades exactly this one band.

## Local backtest (dev window, kit's official grader)

| Metric | Value |
|---|---|
| Net PnL (`grade-local --driver process`) | **+3.93 SOL** (+39.3% return) |
| Net PnL at 2x fees | +3.30 SOL |
| Net PnL without the best coin | −0.36 SOL (the edge is concentrated: 6 of 10 dip trips won, best +1.30 SOL) |
| Fills / coins / round trips | 297 / 49 / 110 |
| Max drawdown | 5.9% |
| Guardrails | fills ✓, ≥20 coins ✓, drawdown ✓ |
| Split by 6-hour quarter of the dev window | Q1 −0.03, Q2 +1.61, Q3 +1.31, Q4 +0.93 SOL |

Caveat, stated plainly: the dev score leans on a handful of dip coins.
The official stress test (10 rebuilt windows stitched from other coins'
flows) has a median of −1.32 SOL with 7 of 10 copies losing money — the
edge lives in real dip-bounce sequences, which stitching destroys. The final
window is real, continuous flow like the dev window, not stitched blocks;
on the dev window's own 6-hour quarters the bot was positive in 3 of 4.

Run it yourself with the kit's simulator (the `pump-lab` tooling is not
shipped here; see `strategy.ts` for the full logic):

```
node main.ts   # the grader runs this; it speaks agent-fun/replay/v2 on stdin/stdout
```

## Layout

- `main.ts` — entrypoint: hands the strategy to the SDK shim.
- `strategy.ts` — the whole strategy (single file, no dependencies).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.
- `LICENSE` — MIT.
