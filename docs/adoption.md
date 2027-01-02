# Adopting it in a repo

## Lint in CI

[Install the package](../README.md#install) and add a script to `package.json`:

```json
{ "scripts": { "plugin:lint": "plugincheck" } }
```

For a narrower check, substitute [the rules or skills linter](../README.md#use).

Add a CI job that checks out, sets up pnpm and the
[supported Node](../README.md#install), installs with `--frozen-lockfile`, and
runs `pnpm run plugin:lint`. The job needs no secrets, and `--ignore-scripts`
installs work. Run it through the script: `npx plugincheck` can fetch a different
package if the local binary is missing.

## Evals

Run evals only with model credentials. Keep sweeps off consumer CI.
For pnpm 12, add this override to the operator
project's `pnpm-workspace.yaml` before installing; it drops promptfoo's unused
local-inference path and its unpatched `sprintf-js`
([GHSA-hp3w-g68c-fv3c](https://github.com/advisories/GHSA-hp3w-g68c-fv3c)):

```yaml
overrides:
  "promptfoo>@huggingface/transformers": "-"
```

Install [OpenCode and a compatible promptfoo](usage.md#run), write a
[provider config](usage.md#provider-config) and use an [isolated run](usage.md#isolated-runs).
After a [sweep](usage.md#sweep), run `pnpm exec skillcheck summarize`.
See [state](usage.md#state) for what to commit and ignore.
