# Hourly Solana dip-and-trend bot

[![make.fun · u-anhtan7d123-hourly-solana-trading-c7512e04](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/Zikri167/makefun-hourly-solana-c7512e04/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/Zikri167/makefun-hourly-solana-c7512e04/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)

Entry for the [make.fun hourly Solana trading bounty](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04).

## Strategy

The bot trades hourly bars across FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH, and WIF, long only, with at most five positions open at once.

It keeps the full close history for every symbol, including any warm-up
bars, and looks at 1-hour, 6-hour, and 24-hour returns once at least 25
closes are available.

Two sleeves do the buying:

- **Dip sleeve.** A symbol down at least 5% over 24 hours whose last hour
  is no worse than -0.3% is treated as a fall that has stopped falling.
  The deepest falls are bought first, at 24% of equity each.
- **Trend sleeve.** Only when at least six of the seven symbols are green
  over 24 hours, symbols up at least 7% on the day and still rising over
  six hours are bought at 17% of equity, strongest first. A symbol the
  dip screen claimed is never bought by the trend sleeve.

Every buy records its decision-bar close, the best close seen since, its
age, and which sleeve opened it. Exits sell the whole position when any
of these fires: a 5.5% stop-loss, a take-profit (9% for dip, 15% for
trend), a trailing giveback once the peak gain is large enough (dip:
armed at +4%, exits 1.2% below the peak; trend: armed at +6%, exits 2.5%
below the peak), or a time stop (22 bars for dip, 36 for trend). After an
exit the symbol rests for two bars before it can be bought again.

If the scored window is past bar 36 and the projected order count would
fall short of nine trades, one small 3% probe position is opened in the
strongest available symbol and closed within three bars, so a quiet
market cannot leave the entry below the minimum trade count.

Buys respect the 25% per-symbol weight cap and available cash, every
order allows up to 300 bps of slippage, and no orders are sent during
warm-up. The bot is fully deterministic: no clock, no environment, no
randomness.

## Running

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` protocol on stdin/stdout
through the vendored shim in `vendor/makefun-bars.ts`.
