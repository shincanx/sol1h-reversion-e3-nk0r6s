# Oversold Bounce, Trend-Gated

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/shincanx/sol1h-reversion-e3-nk0r6s/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/shincanx/sol1h-reversion-e3-nk0r6s/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)

A deterministic paper-trading bot for the make.fun Solana 1H Bar bounty
(`bars-replay/v1`, hourly bars, ranked by net PnL over a cold-start 72-hour
forward window).

## Strategy

Mean reversion, not breakout and not momentum rotation:

- **Stretch measure** — each asset's deviation of close from its EMA12,
  normalised by its own recent hourly volatility (a z-score). Only assets
  stretched to z ≤ −1.6 are candidates.
- **Trend gate** — a dip is only bought while the slow trend is intact
  (close above 97% of EMA48); if most of the basket sits far below its slow
  EMA, the bot treats it as capitulation and stays in cash instead of
  catching knives.
- **Ranking & sizing** — most-stretched first, at most 3 concurrent
  positions, 25% of equity each.
- **Exits** — stretch normalised (z ≥ −0.2), +2.5% target, −2.5% stop, or a
  16-bar time stop, whichever comes first; 2-bar cooldown before re-buying
  the same symbol.
- **Pace guard** — the guardrail needs at least 8 trades; if fills lag the
  pace for a 72-bar window at bars 36/48/60, entry thresholds and filters
  relax progressively so the entry stays compliant.

Everything is built from bars seen so far (no warm-up assumed), uses only
the vendored kit shim in `vendor/makefun-bars.ts`, and is fully
deterministic: no clock, environment, or randomness.
