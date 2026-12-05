# AGENTS.md

`@uinaf/agent-plugin-stuff`: linters (`plugincheck`, `rulecheck`, `skillcheck lint`)
and eval harness (`skillcheck`) for agent plugins, published to npm and used by
uinaf plugin repos. The [README](README.md) has the layout contract and the docs
map.

## Invariants

- The layout under a root is a fixed contract with no config file. Every
  subcommand resolves one root: `--root`, else the cwd.
- `lint` has no dependencies, no network, and no model auth. Consumer CI runs
  it, including installs with `--ignore-scripts`.
- promptfoo and the provider SDKs are optional `peerDependencies`, so a
  lint-only consumer stays small. `run` and `sweep` preflight the peers they
  need and exit 2 with the install command. promptfoo runs from its resolved
  install path; `npx` would fetch an unpinned copy.
- Scratch workdirs stay in the system temp dir, outside the root, so the agent
  cannot read the skill's source, its evals, or the repo's agent guidance.
- `test/fixtures/` is lint input, and one tree is deliberately broken. Keep
  Vitest, Oxlint, and Oxfmt off it; formatting it would change what lint is
  asserted to reject.
- Every push to `main` publishes to npm. Read
  [Releasing](CONTRIBUTING.md#releasing) before touching `release.yml`, the
  `release` environment, tags, or a failed release.

## Commands

Setup and validation: [CONTRIBUTING.md](CONTRIBUTING.md). `pnpm exec vp pack`
builds `dist/` alone.

`run`, `sweep`, and `summarize` spend model auth. Operators run them by hand.
