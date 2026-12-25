# Adopting it in a repo

Run the lint in the consumer repo's CI. Run evals only on a machine with model
auth.

## Lint in CI

```sh
pnpm add -D @uinaf/agent-plugin-stuff
```

```json
{ "scripts": { "plugin:lint": "plugincheck" } }
```

Use `plugincheck` for full plugin repos (skills, rules, manifests, MCP parity),
`rulecheck` for rules only, or `skillcheck lint` for skills only.

Add a CI job that checks out, sets up pnpm and the
[supported Node](../README.md#install), installs with `--frozen-lockfile`, and
runs `pnpm run plugin:lint`. The job needs no secrets, and `--ignore-scripts`
installs work. Run it through the script: a bare `npx plugincheck` resolves the
latest registry version, not the pinned one.

## Evals

Keep sweeps off consumer CI. For pnpm 12, add this override to the operator
project's `pnpm-workspace.yaml` before installing; it drops promptfoo's unused
local-inference path and its unpatched `sprintf-js`
([GHSA-hp3w-g68c-fv3c](https://github.com/advisories/GHSA-hp3w-g68c-fv3c)):

```yaml
overrides:
  "promptfoo>@huggingface/transformers": "-"
```

Install OpenCode and promptfoo, write a
[provider config](usage.md#provider-config), then sweep and summarize:

```sh
npm install --global @opencode/cli
pnpm add -D promptfoo
export SKILLCHECK_OPENCODE_CONFIG=provider.json
skillcheck sweep --agent <provider/model#variant> --judge <provider/model#variant>
skillcheck summarize        # writes .agent-plugin-stuff/scorecards/<UTC-date>.json
```

Keep `.agent-plugin-stuff/scorecards/`, committed here or in a separate evals
repository ([isolated runs](usage.md#isolated-runs)), and gitignore the
results:

```gitignore
.agent-plugin-stuff/results/
```
