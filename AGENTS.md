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
- promptfoo is an optional `peerDependency`, so a lint-only consumer stays
  small. `run` and `sweep` preflight promptfoo and the `opencode` command and
  exit 2 with the install command. promptfoo runs from its resolved install
  path; `npx` would fetch an unpinned copy.
- Agent and judge both run OpenCode, through `src/opencode-provider.ts`, with a
  private `HOME` that holds only the operator's provider config. Results are
  filed by model reference.
- A skill scenario and a behavior scenario share the run, the grading, and the
  state files; `src/scenario.ts` holds the types. A behavior has no skill under
  test, and `--context` installs exactly the files that its hash covers.
- Scratch workdirs stay in the system temp dir, outside the root, so the agent
  cannot read the skill's source, the scenarios, or the repo's agent guidance.
- `test/fixtures/` is lint input, and one tree is deliberately broken. Keep
  Vitest, Oxlint, and Oxfmt off it; formatting it would change what lint is
  asserted to reject.

## Commands

Setup and validation: [CONTRIBUTING.md](CONTRIBUTING.md). `pnpm exec vp pack`
builds `dist/` alone.

`run` and `sweep` spend model credits. Operators run them by hand.
