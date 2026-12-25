# Writing scenarios

A scenario is a directory in a fixed location. One without both required files
is not discovered:

```text
<root>/evals/<skill>/<scenario>/task.md         required: the request
<root>/evals/<skill>/<scenario>/criteria.json   required: how it is graded
<root>/evals/<skill>/<scenario>/workdir/        optional: the starting repository
<root>/evals/<skill>/<scenario>/setup.sh        optional: more history, open changes
```

`<root>/cli/<tool>/evals/` holds the scenarios for `<root>/cli/<tool>/skills/`.
Keep scenarios out of the skill itself: when a skill loads, OpenCode lists files
from its folder, so scenarios there would cost every user context and show the
agent its grading criteria. `run` and `lint` refuse a skill with an `evals/`
directory.

The path is the identity: skill and scenario name the run, the result file, and
the scorecard entry, together with the agent and the variant.

## task.md

The prompt handed to the agent, verbatim. Input files are embedded inline and
written into the workdir before the run:

```md
Fix the failing check in the config below.

======= FILE: config.json =======
{ "retries": -1 }
======= END FILE =======
```

The prompt then says "Input file `config.json` is available in your working
directory." Destinations must stay under the workdir and must not collide.

For more than a few files, use a starting repository.

## workdir/

The starting repository, as an alternative to FILE blocks. The runner copies it
in and commits it to a fresh Git repository as `Dev <dev@example.com>`, so the
agent has a history and a clean status. The installed skills are excluded from
Git.

These rules hold for FILE blocks too, and `skillcheck lint` applies them:

- `.git/`, `.opencode/`, `node_modules/` and `opencode.json[c]` are reserved.
- `AGENTS.md`, `CLAUDE.md`, `.claude/` and `.agents/` are allowed, and OpenCode
  loads the rules and skills in them. A skill there with the ID of an installed
  one is an error, also in a control.
- A symbolic link is an error.

### setup.sh

An optional script for what files alone cannot hold: more commits, branches,
uncommitted changes, symbolic links. Bash runs it in the workdir after the first
commit and before the agent, as the agent's user, with a private `HOME` and
without your keys.

- The agent never sees the script. To give the first commit another message or
  author, amend it here.
- The agent starts from the commit that is `HEAD` after the script.
  Uncommitted changes it leaves do not count as the agent's work.
- A failed exit, or more than 2 minutes, is an error before any model call.

## Writing the task

Write the task the way a user would, without the skill's name, its steps, or
the checklist: routing is part of what is measured.
`skillcheck lint` rejects a task that names any skill in the root.

The agent runs online with a shell and web access, and cannot ask questions. On
a host run it can reach the operator's files, so a task must never ask for a
live mutation such as posting a comment, pushing, publishing, or writing to a shared workspace. Put
that state in fixture files and grade the plan. Checks the agent can run
itself (install, build, test, fetch a public page) are fair to require.

## criteria.json

```json
{
  "type": "weighted_checklist",
  "context": "one line describing what a good answer looks like",
  "checklist": [
    { "name": "short-handle", "description": "what the judge should look for", "max_score": 3 }
  ]
}
```

`type` must be `weighted_checklist` and the checklist non-empty. Every item
needs a non-empty `name`, a positive `max_score`, and either a `description`
for the judge or a [command to run](#run). Weights are relative. `skillcheck
lint` applies these checks and the rules for the optional fields below.

Each item becomes one assertion weighted by `max_score`, in an assert-set with
threshold 0.7. No single item is a veto unless it is [required](#required). A
separate `skill-used` assertion must also pass, so good output without loading
the skill still fails. A completed `skill` call counts as loading, and so does a
read or a shell command that printed the installed `SKILL.md`. A load inside a
subagent does not count.

Write descriptions a judge can check against the deliverable: an observable
property. Weight the items that would make a reviewer reject the
work. Name a specific tool or version only when the skill teaches it;
otherwise grade the property the tool provides.

### run

Prefer a command where one can decide. It costs no judge call and gives the
same answer every time:

```json
{
  "name": "tests pass",
  "max_score": 3,
  "run": "node --test",
  "protected": ["test", "package.json"]
}
```

- Exit 0 scores the item in full. Any other exit, or more than 2 minutes,
  scores 0. A command that could not start at all makes the run an ERROR.
- Bash runs it in the workdir as the agent's user, without your keys,
  while no agent of the run is running. The agent never sees the command.
- Each command gets its own copy of the finished workdir, so it may change or
  delete files. The installed skills are not in the copy.
- `protected` lists files and directories to restore first, so an agent cannot
  pass by editing the check. Files it added to a protected directory stay.
- `$BASE` is the commit the agent started from. It and `protected` need a
  [starting repository](#workdir).
- To debug a command, run it in the finished workdir: it stays in the scratch
  directory until the next run of the scenario.

### required

`"required": true` makes an item a veto: the trial fails when the item scores
below 0.7, whatever the total is. Use it for an item that alone makes the result
wrong, such as a broken build, a deleted user file or a false claim. Leave it out
where a good result could still miss the item: when everything is required, the
score no longer says how close a run came.

It works for judged items and commands, and it does not change the score. The
FAIL line and `required_failed` in the scorecard name the item. promptfoo does
not know the rule, so `success` in the result file can still be true.

### skill_use

| Value                  | Use                                                     |
| ---------------------- | ------------------------------------------------------- |
| `"required"` (default) | The skill must load                                     |
| `"optional"`           | Out-of-lane scenario; loading is recorded, never failed |
| `"forbidden"`          | Near miss: fails when this skill loads                  |

## Trigger scenarios

A trigger scenario measures whether a natural prompt loads this skill when
adjacent skills compete for it. `"install"` names other skills under the same
root to install beside it. A [hidden skill](#hidden-skills) named here is listed
too, so naming every skill shows them all competing. `"all"` installs what your
users have listed: every skill that is not hidden. Alternatives must be real
directories, not symlinks.

- Positive: `"required"` with the alternatives installed. It fails when the
  agent routes elsewhere or loads nothing.
- Near miss: `"forbidden"` on a prompt that belongs to a neighbor or to no
  skill. The skill-used rate counts the misfires.

Such a scenario means something only when the model chooses, so it runs only as
`auto`. A `named` run or sweep skips it with a message and records nothing. That
is the default for a [hidden skill](#hidden-skills): pass `--invocation auto` to
run its near misses.

Keep the checklist on the outcome the right lane should produce, so a near
miss that loads nothing but does the work badly still fails. A control run of
either installs nothing and requires nothing.

## What the judge sees

The agent's final message and its work. The judge sees neither `task.md` nor
`context`, so write each description to stand alone.

With a [starting repository](#workdir), the work is:

- The Git diff from the state the agent started in to the finished workdir,
  committed or not, with a list of the changed files. Files that Git ignores
  are missing.
- The shell commands the agent ran, without their output and without skill
  names and skill files, so that the judge cannot tell the variants apart.
  Loading a skill leaves no trace, and any other use of its name reads `[name]`.
  Each command is capped at 1,000 characters, and the last 12,000 are shown.

With FILE blocks, the work is every workdir file that differs from the pre-run
manifest. Deleted inputs, unreadable files, and non-regular files are named
rather than read.

`.git/`, `.opencode/`, `node_modules`, and tool caches are skipped. Each file is
capped at 16,000 characters and the total at 64,000. Keep fixtures small enough
that the deliverable fits.

## Hidden skills

A skill with `disable-model-invocation: true` is invoke-only, so its scenarios
run as `named` by default: the prompt names the skill and points to its installed
`SKILL.md` relative to the working directory. [`--invocation auto`](usage.md#invocation)
gives the plain task and strips the flag from the eval copy, so OpenCode lists
the skill.

## The workdir

Each trial runs in a fresh directory under the system temp dir, outside the
root, so the agent cannot reach the skill's source, the scenarios, or the
repository's agent guidance.

- The skill is installed in `.opencode/skills/`.
- A symbolic link inside an installed skill is rejected.
- Sibling skills the skill links to, followed transitively, are installed
  beside it, so links such as `../other/SKILL.md` resolve. A control run
  installs none of them.
- A trial is stopped after 15 minutes and a judge call after 5; both are errors.
  Every process a trial started in its workdir is killed when the trial ends.
- A process the agent leaves running, such as a server, holds OpenCode open. The
  run then ends 30 seconds after the final answer and keeps its result, with
  [`left_running`](usage.md#measures) recorded.
