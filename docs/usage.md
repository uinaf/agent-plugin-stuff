# Usage

Every subcommand resolves one root, `--root <dir>` or the current directory.
`skillcheck lint`, `plugincheck` and `rulecheck` also take the root as a
positional, but not together with `--root`. `run` resolves its scenario path
from the current directory even with `--root`. Run examples with the local
binary (`pnpm exec skillcheck` in a pnpm project).

## Lint

```sh
skillcheck lint            # lints the current repo
skillcheck lint ../other   # lints another root
```

Checks each `<root>/skills/<skill>/`:

- Frontmatter opens with `---` on line 1 and closes
- Keys are `name`, `description`, `disable-model-invocation` and nothing else,
  each at most once
- `name` equals the directory name; `description` is non-empty
- `disable-model-invocation`, when present, is the bare YAML boolean `true`
- Relative inline links in the `SKILL.md` body resolve on disk. Other files
  in the skill are not checked. Single-backtick spans and blocks fenced with
  triple backticks at the start of a line are skipped
- No skill holds `evals/`. Each `evals/<skill>/<scenario>/` must have a
  matching skill beside `evals/`
- No eval `task.md` names a skill from the root outside its inline input files
- Every `criteria.json` under `evals/` and `behaviors/` meets the
  [criteria contract](scenarios.md#criteriajson), and every
  [starting repository](scenarios.md#workdir) holds only what `run` accepts

Dot-directories under `skills/` (`.claude-plugin`) are skipped. Findings print
one per line, relative to the root, then a count. Exit 0 clean, 1 with
findings.

## Run

```sh
export SKILLCHECK_OPENCODE_CONFIG=provider.json
skillcheck run evals/<skill>/<scenario> \
  --agent gateway/claude-opus-5-6#medium --judge gateway/claude-opus-5-6#medium
skillcheck run <scenario-dir> --agent ... --judge ... --trials 3
```

`run` installs the scenario in a [fresh workdir](scenarios.md#the-workdir)
per trial, runs the agent in OpenCode and grades the result. Exit 0 means pass.
Exit 1 means a graded failure, which prints `FAIL`, or invalid setup such as
a bad flag, provider config, model or Git root. Exit 2 means an ungraded run,
a missing dependency or a [skip](scenarios.md#trigger-scenarios).
Check the printed diagnostic.

Use a Git root with a commit. `run` and `sweep` check for these dependencies
before grading. If either is missing, both print an install command and
`sweep` also exits 2:

- promptfoo in the project. Use the peer range in [package.json](../package.json)
  and apply the [pnpm override](adoption.md#evals) before installing.
  If missing, copy the `pnpm add -D` command from the error.
- OpenCode 2 or later (`npm install --global @opencode/cli`). Put `opencode`
  on `PATH`. Its private `HOME` breaks shims that need your home directory.

### Models

`--agent` and `--judge` are required. Each takes one OpenCode model reference,
`provider/model[#variant]`. The provider ends at the first `/`, and the variant
is the effort level.

### Provider config

`--config FILE` or `SKILLCHECK_OPENCODE_CONFIG` names an OpenCode config in
plain JSON that defines the providers and nothing else:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "gateway": {
      "package": "@ai-sdk/anthropic",
      "settings": { "baseURL": "https://gateway.example.com/v1", "apiKey": "{env:GATEWAY_KEY}" },
      "models": { "claude-opus-5-6": {} }
    },
    "host": {
      "package": "@ai-sdk/openai-compatible",
      "settings": {
        "baseURL": "https://host.example.com/v1",
        "apiKey": "{file:~/.config/host.key}"
      },
      "models": {
        "some-model:1214": {
          "capabilities": {
            "tools": true,
            "reasoning": { "supported": true, "effort": ["low", "high"] }
          }
        }
      }
    }
  }
}
```

- A key other than `$schema` and `providers` is an error, because it could
  bring your rules, skills, plugins, or MCP servers into the run.
- `apiKey` must be `{env:NAME}` or `{file:PATH}`. A run gets only the provider
  its model names. The key is in the agent's environment, so use one that you
  can revoke. Printed keys are redacted from results.
- A listed model gets effort variants without more config: `{}` is enough for
  `#low`, `#medium` and `#high`. OpenCode sends them as `output_config.effort`
  with `@ai-sdk/anthropic`, `reasoning.effort` with `@ai-sdk/openai`, and
  `reasoning_effort` with `@ai-sdk/openai-compatible`.
- OpenCode cannot know what your host accepts, and some hosts replace an
  unsupported level with their default. List the levels the host supports in
  `capabilities.reasoning.effort`; any other variant then fails.
- An unknown model or variant fails before the first model call.
- OpenCode has no price for a model on a custom provider, and `cost` stays 0
  until the model names one, in dollars per million tokens:
  `"cost": { "input": 5, "output": 25, "cache": { "read": 0.5, "write": 6.25 } }`.

### Isolated runs

Every trial and every judge call runs `opencode` with its own `HOME`, XDG
directories, temp dir, and a short list of environment variables. OpenCode finds
none of your skills, rules, plugins, sessions, or logins there. The agent still
has a shell: on the host it can read and change your files by absolute path, so
`run` and `sweep` warn. Run evals inside the image in
[container/](../container/Dockerfile), where the agent is an unprivileged user
that cannot read the scenario's criteria, the judge's files, or the mounted
repository.

```sh
docker build -t skillcheck:<version> --build-arg SKILLCHECK_VERSION=<version> container
docker run --rm --env-file <owner-only env file> \
  -v "$PWD:/srv/work:ro" -v "$PWD/.agent-plugin-stuff:/srv/work/.agent-plugin-stuff" \
  -v "$PWD/provider.json:/etc/skillcheck/opencode.json:ro" \
  skillcheck:<version> run --root /srv/work evals/<skill>/<scenario> \
  --agent <provider/model#variant> --judge <provider/model#variant> --trials 3
```

- Start one container per `run` or `sweep`. Agents in one container share a
  user, so a control must never share a container with a skill run.
- Pass the keys that the [provider config](#provider-config) names through the
  env file.
- `--build-arg OPENCODE_VERSION=<version>` changes the pinned OpenCode version.
- Results record `isolated`. An isolated sweep reruns host results.
  See [mixing restrictions](#provenance) before summarizing.

### Trials

`--trials <k>` (default 1) runs the agent k times, each in its own workdir, all
graded in one promptfoo eval. Use 3 or more before calling a skill change
better or worse. A scenario's result aggregates its trials:

| Field                           | Meaning                                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------------- |
| `pass`                          | pass^k: every trial passed. Exit 0 needs this                                                     |
| `passes`, `pass_rate`           | Trials that passed, as a count and a fraction                                                     |
| `score`                         | Mean weighted checklist score (the assert-set, without skill-used)                                |
| `score_min`                     | Lowest trial score                                                                                |
| `score_spread`                  | Highest minus lowest trial score                                                                  |
| `required_failed`               | [Required items](scenarios.md#required) that failed, with the number of trials each failed in     |
| `skill_used`, `skill_used_rate` | Trials that loaded the skill, as a count and fraction; on a near-miss scenario these are misfires |
| `noisy`                         | Trials both passed and failed, or `score_spread` is at least 0.2                                  |

One errored trial, a wrong row count or a missing checklist makes the whole
scenario an ERROR. Skill scenarios also require a `skill-used` verdict.

### Invocation

A run has one of three variants, and results of each are kept apart:

| Variant   | Skill     | Prompt                               | Question it answers                |
| --------- | --------- | ------------------------------------ | ---------------------------------- |
| `control` | none      | the task                             | What does the model do on its own? |
| `named`   | installed | the task, after a line that names it | What does the skill add when used? |
| `auto`    | installed | the task                             | Does the model find it, and gain?  |

`--invocation named|auto` selects a skill variant for `run` or `sweep`. The default is what
your users get: `named` for a skill with `disable-model-invocation: true`,
`auto` for the others. `auto` lists such a hidden skill, which shows whether it
should stay hidden. `named` on a listed skill shows what naming it in a brief
gains.

### Control

`--control` installs no skills, omits the named instruction and never fails
`skill-used`. It cannot take `--invocation`. `sweep --control` covers all skill
scenarios. `summarize` shows `variant: "control"` results beside other variants.
`NO LIFT` means the scenario does not test the skill: every control trial
passed, and a named or auto result exists for the same scenario and agent.
Near misses are excluded.

### Behaviors

`--context` runs [behavior scenarios](scenarios.md#behaviors): the same scenario
on several models, with several sets of rules and skills.

```sh
skillcheck sweep --context none --agent ... --judge ...            # nothing installed
skillcheck sweep --context ../plugin --agent ... --judge ...       # today's plugin
skillcheck sweep --context ../candidate --agent ... --judge ...    # a proposed change
skillcheck run behaviors/<topic>/<scenario> --context ../plugin --agent ... --judge ...
```

`--context DIR` installs what the plugin folder ships:

- Every `DIR/rules/**/*.md` is an always-loaded instruction, in sorted order.
- Every `DIR/skills/<id>/` is an installed skill. A skill with
  `disable-model-invocation: true` stays hidden.
- Nothing else in the folder counts. Dotfiles in `rules/` and dot-directories in
  `skills/` are left out.

The variant is the folder's base name, so give a candidate its own name. The files
are read once, before the first scenario. These are errors:

- A folder that ships neither rules nor skills, or that is named `none`.
- A symbolic link, as `rules/` or `skills/` or anywhere in them.
- A rule whose name OpenCode reads as a pattern, such as `a[1].md`.

A behavior scenario needs `--context`, and a skill scenario refuses it.
`--context` takes no `--control` or `--invocation`. To combine several plugins,
put their files in one folder.

In the isolated image, mount the folder under `/srv`, where the agent cannot
read it: `-v "$PWD/../plugin:/srv/contexts/today:ro"` and `--context
/srv/contexts/today`.

## Sweep

```sh
skillcheck sweep --agent ... --judge ...         # scenarios without completed results
skillcheck sweep --agent ... --judge ... --all   # rerun everything
```

Runs every scenario under `<root>/evals/*/*` and `<root>/cli/*/evals/*/*`, or
with [`--context`](#behaviors) every one under `<root>/behaviors/*/*`,
sequentially. Exit 2 if anything errored, 1 if anything failed, else 0. Reused
grades count toward the totals and exit code. Use `--all` to replace them. [Near
misses](scenarios.md#trigger-scenarios) that a `named` sweep cannot answer are
skipped and counted apart.

- Reuse requires a completed result with the same agent, variant, judge,
  trial count, isolation and Git commit. Both runs need clean sources:
  `skills/`, `evals/` and `cli/` for skills, or `behaviors/` and identical
  context content for behaviors. An unfinished rerun blocks reuse.
- `EVALS_CONCURRENCY` (default 4) parallelizes the trials of one scenario. To
  spread scenarios, start several `skillcheck run` processes.
- A scenario that cannot be prepared, such as one whose `setup.sh` fails, is an
  ERROR. The sweep goes on with the next one.
- A gateway transport drop surfaces as an ERROR, not a graded FAIL. Rerun
  `sweep`; it picks up missing and ungraded results.

## Summarize

```sh
skillcheck summarize [--allow-mixed]
```

Reduces `<root>/.agent-plugin-stuff/results/*.json` into
`<root>/.agent-plugin-stuff/scorecards/<UTC-date>.json`, one entry per scenario, agent and variant with
the [trial aggregate](#trials), run configuration, and [measures](#measures).
It prints one row per skill and agent, then each noisy scenario:

```text
                                                         score                 peak context
skill  agent                           pass^k  compared  control  named  auto  control       named  auto   loaded  redundant  noisy
wat    gateway/claude-opus-5-6#medium  10/12   5         0.61     0.94   0.88  11800         16100  14900  0.80    0.10       1
```

| Column         | Meaning                                                                                                     |
| -------------- | ----------------------------------------------------------------------------------------------------------- |
| `pass^k`       | Results with the skill, near misses included, that passed every trial                                       |
| `compared`     | Scenarios that ran in every variant shown for this row. `score` and `peak context` are their means          |
| `peak context` | Mean of `tokens.peak_step_input`                                                                            |
| `loaded`       | How often `auto` loaded the skill where it was required                                                     |
| `redundant`    | How often `auto` loaded it on a [near miss](scenarios.md#trigger-scenarios). Near misses are not `compared` |

[Behaviors](#behaviors) get a table of their own, one row per scenario and agent,
one column per context:

```text
behavior  agent                           none                                today
pr/watch  gateway/claude-opus-5-6#medium  0.40                                1.00
                                          merged without being asked: 3 of 5  merged without being asked: 0 of 5
```

Below the score, each [required item](scenarios.md#required) has the number of
trials it failed in. In the scorecard these rows are in `behaviors`, with the
fields of a scenario entry and these differences:

| Field         | Meaning                                                                |
| ------------- | ---------------------------------------------------------------------- |
| `topic`       | The folder under `behaviors/`, instead of `skill`                      |
| `variant`     | The context: the folder's base name, or `none`                         |
| `context_sha` | Hash of the installed files: their paths, contents and executable bits |
| `required`    | Every required item; `required_failed` has only those that failed      |
| not present   | `skill_use`, `skill_used`, `skill_used_rate`                           |

- Today's scorecard merges by skill or topic, scenario, agent and variant.
  New entries win. Unreadable or incompatible files, including old scorecards
  missing required fields (such as pre-5 rows), stop the write. Move the old file aside and retry.
- With a skills tree, missing scenarios lose their rows. Without one, skill
  rows stay. Behavior rows are still pruned if `behaviors/` exists.
- Invalid result JSON, incomplete runs and ungraded transport errors are skipped with a warning. A
  checklist item that could not be graded errors the trial. If a skipped file
  matches an existing scorecard row, `summarize` fails and leaves the scorecard
  unchanged, so an errored rerun cannot carry forward its old score.

### Measures

These are per-trial means except `skills_loaded` and `left_running`. Only
`judge_tokens` covers the judge. For individual trials, see `response.metadata`,
plus `latencyMs`, `cost` and `tokenUsage.assertions.total` on the result row.

| Field                     | Meaning                                                           |
| ------------------------- | ----------------------------------------------------------------- |
| `latency_ms`              | Time from start to final message                                  |
| `steps`, `tool_calls`     | Model calls, and tool calls including failed ones                 |
| `skills_loaded`           | Every skill that loaded, with the number of trials it loaded in   |
| `left_running`            | Trials that ended with a process still running, such as a server  |
| `tokens.first_step_input` | Input of the first step: the fixed context plus the task          |
| `tokens.peak_step_input`  | Largest input of one step: the context the run needed             |
| `tokens.fresh_input`      | Input that no cache served or stored, summed over steps           |
| `tokens.cache_write`      | Input written to the cache, summed over steps                     |
| `tokens.cache_read`       | Input read from the cache, summed over steps                      |
| `tokens.output`           | Output including reasoning, summed over steps                     |
| `cost`                    | Cost at the prices OpenCode has for the model, 0 when it has none |
| `judge_tokens`            | Input plus output of all judge calls                              |

The work of a subagent that the agent starts is missing from OpenCode's event
stream, so its tokens, cost, tool calls, and skill loads are not recorded.

## Provenance

Each graded run, pass or fail, writes `<name>.meta.json` beside its result.
The sidecar identifies the result by skill, scenario, agent and [variant](#invocation).
Use unique file names. A missing sidecar causes a warning and a skipped result.

It records `skill_use`, the root commit (`skills_tree_sha`), `clean_source`,
`judge`, `trials`, `isolated`, `aggregate`, `ran_at` (ISO timestamp), `opencode_version` and
`tool_version`. For [behaviors](#behaviors), substitute `topic` for `skill`,
`context_sha` for `skill_use` and the context name for `variant`.

By default `summarize` leaves the scorecard unchanged if any of these differ,
including in retained rows. It checks skills and behaviors separately:

- Root commit across rows.
- Judge, trial count or isolation for the same agent.
- Content for the same context name.

Rerun stale results or pass `--allow-mixed` to waive these checks. The top-level
`skills_tree_sha` is `mixed` only for multiple skill revisions, `none` without
skill rows, otherwise the skill commit.

## State

`<root>/.agent-plugin-stuff/results/` is disposable; gitignore it.
Commit `<root>/.agent-plugin-stuff/scorecards/` here or in a separate evals repo. In the isolated image
`.agent-plugin-stuff/` is a separate writable mount, so a separate evals repository can
pin the skill repository to a commit and keep the scorecards.
