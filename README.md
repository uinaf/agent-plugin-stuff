![agent-plugin-stuff — lint and eval harness for agent skills.](https://uinaf.dev/og/banner/agent-plugin-stuff.png)

# uinaf/agent-plugin-stuff

Check plugin files in CI without model credentials. To see how a skill or
set of rules changes what an agent does, run graded scenarios in OpenCode.

## Install

Use [a supported Node release](package.json) (`engines.node`).
Lint needs no regular dependencies or install scripts.

```sh
pnpm add -D @uinaf/agent-plugin-stuff
```

## Use

```sh
pnpm exec plugincheck          # skills, scenarios, rules, manifests and MCP parity
pnpm exec rulecheck            # nonempty Markdown rules and links
pnpm exec skillcheck lint      # skills and scenarios
pnpm exec skillcheck summarize # scorecard for recorded results
```

`skillcheck run` grades one scenario. `skillcheck sweep` runs eligible scenarios.
Both spend model credits. [Set up OpenCode, promptfoo and a provider](docs/adoption.md#evals)
and [isolate the run](docs/usage.md#isolated-runs) before starting.

## Layout contract

The layout is fixed. There is no layout config file. See [usage](docs/usage.md)
for root selection.

```text
<root>/plugin.json                                   manifest checked by plugincheck
<root>/.claude-plugin/plugin.json                    manifest name/description parity
<root>/mcp.json, .mcp.json, mcp_config.json          MCP server parity
<root>/rules/<rule>.md                               plain Markdown + links
<root>/skills/<skill>/SKILL.md                       linted
<root>/evals/<skill>/<scenario>/                     skill scenario
<root>/behaviors/<topic>/<scenario>/                 behavior scenario, no skill under test
<root>/.agent-plugin-stuff/                          results, scorecards
```

`cli/*/skills/` and `cli/*/evals/` are scanned too, for repos that keep a skill
next to the CLI it documents.

## Docs

| Doc                                                                                                | When                                  |
| -------------------------------------------------------------------------------------------------- | ------------------------------------- |
| [Usage](docs/usage.md)                                                                             | Commands, flags and measures          |
| [Scenarios](docs/scenarios.md)                                                                     | Writing an eval scenario              |
| [Adoption](docs/adoption.md)                                                                       | Wiring the lint into another repo     |
| [Contributing](CONTRIBUTING.md)                                                                    | Local setup and the verify gate       |
| [Releasing](docs/releasing.md)                                                                     | Recovering a failed release           |
| [Skill quality](https://github.com/altaywtf/ffss/blob/main/skills/write/references/agent-files.md) | Writing and auditing the skill itself |
| [Security](https://github.com/uinaf/agent-plugin-stuff/security/policy)                            | Reporting a vulnerability             |

## License

MIT · undefined is not a function LLC
