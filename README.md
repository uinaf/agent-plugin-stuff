![agent-plugin-stuff — lint and eval harness for agent skills.](https://uinaf.dev/og/banner/agent-plugin-stuff.png)

# uinaf/agent-plugin-stuff

Linters and eval harness for agent plugins, skills, and rules: keyless
structural linters (`plugincheck`, `rulecheck`, `skillcheck lint`) any repo can
run in CI, and an eval loop (`skillcheck`) that runs a skill, or a set of rules,
in OpenCode on the model you name and grades what it makes the agent do.

## Install

```sh
pnpm add -D @uinaf/agent-plugin-stuff
```

Node 24 or newer. The lint-only install has no regular dependencies and runs
no install scripts. Evals need OpenCode and promptfoo
([adoption](docs/adoption.md)).

## Use

```sh
pnpm exec plugincheck                        # skills + rules + manifests + MCP parity
pnpm exec rulecheck                          # nonempty Markdown rules + links
pnpm exec skillcheck lint                    # skills + eval scenarios only
pnpm exec skillcheck summarize               # per-scenario and per-skill scorecard

# one scenario, graded end to end; sweep runs them all
pnpm exec skillcheck run evals/wat/basic --config provider.json \
  --agent gateway/claude-opus-5-6#medium --judge gateway/claude-opus-5-6#medium

# what a model does in a situation, with the rules and skills of a plugin folder
pnpm exec skillcheck run behaviors/pr/watch --context ../plugin --config provider.json \
  --agent gateway/claude-opus-5-6#medium --judge gateway/claude-opus-5-6#medium
```

`run` and `sweep` need a [provider config](docs/usage.md#provider-config) and
spend model credits.

## Layout contract

Fixed, with no config file. Every command reads one root: `--root <dir>`, or
the current directory. The linters also take it as a positional, but not with
`--root`.

```text
<root>/plugin.json                                   manifest checked by plugincheck
<root>/.claude-plugin/plugin.json                    manifest name/description parity
<root>/mcp.json, .mcp.json, mcp_config.json          MCP server parity
<root>/rules/<rule>.md                               plain Markdown + links
<root>/skills/<skill>/SKILL.md                       linted
<root>/evals/<skill>/<scenario>/task.md              the problem + input files
<root>/evals/<skill>/<scenario>/criteria.json        the weighted checklist
<root>/evals/<skill>/<scenario>/workdir/             optional starting repository
<root>/evals/<skill>/<scenario>/setup.sh             optional history for it
<root>/evals/<skill>/<scenario>/bin/                 optional fake tools
<root>/behaviors/<topic>/<scenario>/                 the same files, no skill under test
<root>/.agent-plugin-stuff/                          results, scorecards
```

`cli/*/skills/` and `cli/*/evals/` are scanned too, for repos that keep a skill
next to the CLI it documents.

## Docs

| Doc                                                                                                | When                                  |
| -------------------------------------------------------------------------------------------------- | ------------------------------------- |
| [Usage](docs/usage.md)                                                                             | Every subcommand, flag, and measure   |
| [Scenarios](docs/scenarios.md)                                                                     | Writing an eval scenario              |
| [Adoption](docs/adoption.md)                                                                       | Wiring the lint into another repo     |
| [Contributing](CONTRIBUTING.md)                                                                    | Local setup and the verify gate       |
| [Releasing](docs/releasing.md)                                                                     | Recovering a failed release           |
| [Skill quality](https://github.com/altaywtf/ffss/blob/main/skills/write/references/agent-files.md) | Writing and auditing the skill itself |
| [Security](https://github.com/uinaf/agent-plugin-stuff/security/policy)                            | Reporting a vulnerability             |

## License

MIT · undefined is not a function LLC
