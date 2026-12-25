# R7 Core-Sleeve Momentum

[![make.fun · u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/HALCYON1803/solana-1h-r7-v3/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/HALCYON1803/solana-1h-r7-v3/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)

Paper-trading bot for the make.fun Solana 1H Bar Paper bounty
(`bars-replay/v1`, entrypoint `main.ts`, 10,000 USDC paper capital,
10bp fee + 5bp slippage, 25% per-symbol cap, 7 symbols:
FARTCOIN/JITOSOL/POPCAT/RAY/SOL/WETH/WIF). No real funds are traded.

## Strategy

- **Core (50%)** spread equally over the whole universe, scaled by
  market breadth between a floor of 80% of the core budget
  (`core_floor = 0.80`) and the full budget.
- **Momentum sleeve (50%)** to the top-3 symbols by score, only while
  score is positive and the EMA12/48 trend is up (`sleeve_min = 0`:
  no qualifying name, the capital stays in cash). Sleeve gross scales
  with the average qualifying score, 50% of budget on a weak signal
  up to full at a 3% average score.
- **Score** = weighted 6h/12h/24h momentum (0.45/0.35/0.20) plus
  0.75 × (EMA12/EMA48 − 1). Causal only: closed bars already delivered.
- **Risk**: per-symbol target cap 24% (harness cap 25%, buffer for the
  one-bar fill latency); winners above target run up to the cap instead
  of being trimmed; drawdown brake halves every target while equity is
  below 88% of its running peak.
- **Execution**: rebalance every 6 bars, ignore deltas under 3% of
  equity (15bp a side makes small churn pure bleed), sells before buys,
  buys sized to cash on hand.

## Dev-window grade (kit harness, process driver)

136-bar dev window: net −$261.47 vs buy-and-hold −$869.34
(margin +$607.87), max drawdown 4.79%, 17 trades, 0 rejected,
fees $16.52, exposure 42.4%. Guardrails: ≥8 trades ✓, DD ≤25% ✓,
beats buy-and-hold on dev ✓. The final is a forward 72h window, so
the parameters above favour regime robustness over dev-window fit:
the trend gate and signal scaling were checked on both halves of the
dev window and on synthetic up/flat/down paths.

## Layout

- `main.ts` — the bot (readable source, no build step; Node ≥22.18
  runs the TypeScript directly).
- `vendor/makefun-bars.ts` — the kit SDK speaking `bars-replay/v1`.
- `LICENSE` — MIT.
