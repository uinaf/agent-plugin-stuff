# AGENTS.md

## Invariants

- Keep the [layout](README.md#layout-contract) fixed and config-free.
  Preserve [root selection](docs/usage.md) across commands.
- Keep lint dependency-free, offline and keyless, even with `--ignore-scripts`.
- Keep promptfoo an optional peer. Resolve its installed path; `npx` could
  fetch an unpinned copy. Preserve [preflight errors](docs/usage.md#run).
- Run agent and judge through `src/opencode-provider.ts` with private homes.
  Pass only the selected provider. File results by model reference.
- Share execution, grading and state across both [scenario types](src/scenario.ts).
  Behaviors test no skill. Install exactly the files hashed for `--context`.
- Keep scratch directories in system temp outside the root to avoid loading
  repo guidance or exposing scenarios and skill sources. [Host runs still have
  filesystem access](docs/usage.md#isolated-runs).
- `test/fixtures/` is lint input, and one tree is deliberately broken. Keep
  Vitest, Oxlint, and Oxfmt off it; formatting it would change what lint is
  asserted to reject.

## Commands

Setup and validation: [CONTRIBUTING.md](CONTRIBUTING.md). `pnpm exec vp pack`
builds `dist/` alone.

`run` and `sweep` spend model credits. Operators run them by hand.
