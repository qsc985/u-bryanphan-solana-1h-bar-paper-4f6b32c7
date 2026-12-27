# Solana 1H Bar Paper Sprint — breadth-tiered momentum bot

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/qsc985/u-bryanphan-solana-1h-bar-paper-4f6b32c7/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/qsc985/u-bryanphan-solana-1h-bar-paper-4f6b32c7/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`agent-fun/bars-replay/v1`, hourly bars of FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF),
ranked by net PnL over the 72-hour final window, with a prize only for beating the equal-weight
buy-and-hold house baseline, at least 8 trades, and max drawdown at most 25%.

## Strategy

- **Breadth-tiered gross exposure.** The median 12h drift across the universe and the share of
  names drifting up set total exposure in discrete tiers: 95% only on a confirmed broad advance,
  82% on a mild one, 62% on a flat tape, 42% in a broad dip and 22% in a broad sell-off, also
  capped by breadth itself. Exposure falls instantly but rises at most 25 points per rebalance,
  so one green bar inside a sell-off cannot flip the book back to full risk. Cash — not the
  laggards — does the work when everything falls together; that asymmetry against an
  always-fully-invested baseline is the main edge.
- **Volatility-scaled cross-sectional momentum.** Each symbol is scored on its 4h/9h/18h log
  returns, normalised by horizon and by its own hourly volatility, so a wild memecoin and a
  quiet wrapped asset are compared on the same scale. The bot holds the top 4 symbols with
  weights tilted by score and toward calmer names, hard-capped at 23.5% each (just under the
  25% weight cap). A 42% diversified toe-hold is bought on the first bar, before any history
  exists; with a warm-up of 18+ bars it ranks immediately instead.
- **Cheap rebalancing.** Rebalance every 8 bars with a 4.5%-of-equity hysteresis band to avoid
  fee/slippage churn (10 + 5 bps); sells are decided before buys, with a buy-only follow-up
  pass on the next bar spending the sell proceeds toward the same cached targets.
- **Guards.** A crash guard checked every bar trims exposure to 38% (weakest first) when the
  median name is down 2.5%+ over 6h; a per-position trailing stop cuts a name 14% below its
  peak close while well underwater, then benches it for 16 bars; a portfolio drawdown guard
  caps exposure at 35% while equity is more than 8% below its peak; and a trade-count guard
  tightens the hysteresis band late in the window if fewer than 8 trades have filled.

On the kit's dev window (a falling tape: buy-and-hold −869 USDC) this bot scored −480 USDC
with 77 trades and 5.6% max drawdown, reproduced byte for byte across the two executions.

No clock, no randomness, no network: identical bars produce identical orders, so the two
grading executions match byte for byte. Parameter variants tried on the dev window
(12-bar rebalance, wider hysteresis, lower exposure tiers) all scored worse and were
reverted; the shipped constants are the best of those tested.

## Layout

- `main.ts` — the bot (entrypoint, run as `node main.ts` on Node 22).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK, vendored unchanged.
