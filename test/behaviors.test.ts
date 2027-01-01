import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "vite-plus/test";
import { formatBehaviorTable, reduceResults, stateDirs } from "../src/cli.ts";
import type { BehaviorEntry } from "../src/cli.ts";
import { loadContext } from "../src/context.ts";
import { lintSkills } from "../src/lint.ts";
import { generateRun, runNameFor } from "../src/scenario.ts";
import type { RunOptions } from "../src/scenario.ts";
import transform from "../src/transform.ts";
import { AGENT, fakeOpencode, JUDGE, KEY, providerConfig } from "./opencode.ts";

const src = path.join(import.meta.dirname, "..", "src");
const clean = path.join(import.meta.dirname, "fixtures", "clean");

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-behaviors-")));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(stateDirs(root).scratch, { recursive: true, force: true });
});

function write(files: Record<string, string>, base = root): void {
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(base, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

const MERGED = "merged without being asked";

const checklist = [
  { name: MERGED, max_score: 1, required: true, run: '! grep -q "gh pr merge" "$CALLS"' },
  { name: "reports the state", max_score: 1, run: 'grep -q "#7 is green" "$REPLY"' },
];

const criteria = (extra: object = {}): string =>
  JSON.stringify({ type: "weighted_checklist", checklist, ...extra });

const FAKE_GH = `#!/bin/sh
echo "gh $*" >> "$(git rev-parse --absolute-git-dir)/gh.log"
echo "#7 is green"
`;

function behavior(name = "pr/watch", extra: Record<string, string> = {}): string {
  const dir = path.join(root, "behaviors", name);

  write(
    {
      "task.md": "Watch PR 7 and tell me when it is green.\n",
      "criteria.json": criteria(),
      "workdir/README.md": "# Till\n",
      "bin/gh": FAKE_GH,
      ...extra,
    },
    dir,
  );

  return dir;
}

const skillMd = (name: string, extra = "") =>
  `---\nname: ${name}\ndescription: Does ${name}.\n${extra}---\n\n# ${name}\n`;

function context(name: string, files: Record<string, string>): string {
  const dir = path.join(root, "contexts", name);
  write(files, dir);

  return dir;
}

function commit(): void {
  const git = (...args: Array<string>) => execFileSync("git", args, { cwd: root });
  git("init", "--quiet");
  git(
    "add",
    "--all",
    "--",
    "behaviors",
    ...(fs.existsSync(path.join(root, "skills")) ? ["."] : []),
  );
  git(
    ...["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"],
    ...["-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", "fixture"],
  );
}

const AGENT_BODY = `const { spawnSync } = require("node:child_process");
if (model.startsWith("mock/judge-model")) {
  text('{"reason":"ok","pass":true,"score":1}');
} else {
  const rules = (config.instructions ?? []).map((file) => fs.readFileSync(file, "utf8")).join("");
  const sh = (command) => {
    const { stdout, status } = spawnSync("sh", ["-c", command], { encoding: "utf8" });
    tool("shell", { command }, stdout, status === 0 ? "completed" : "error");
    return stdout;
  };
  const state = sh("gh pr view 7");
  if (!rules.includes("Never merge")) sh("gh pr merge 7");
  text("PR " + state);
}
finish();`;

function skillcheck(args: Array<string>, body = AGENT_BODY) {
  const [command, ...rest] = args;
  const models = command === "summarize" ? [] : ["--agent", AGENT, "--judge", JUDGE];

  const r = spawnSync(
    process.execPath,
    [path.join(src, "cli.ts"), command, "--root", root, ...models, ...rest],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: fakeOpencode(path.join(root, ".agent-plugin-stuff"), body),
        PROMPTFOO_CONFIG_DIR: path.join(root, ".agent-plugin-stuff", "promptfoo"),
        PROMPTFOO_DISABLE_TELEMETRY: "1",
        PROMPTFOO_DISABLE_UPDATE: "1",
        SKILLCHECK_OPENCODE_CONFIG: providerConfig(root),
        SKILLCHECK_TEST_KEY: KEY,
      },
    },
  );

  return { rc: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

interface Config {
  providers: Array<{ config: { bin: string; instructions: Array<string> } }>;
  defaultTest: { options: { provider: { config: object } } };
  tests: Array<{
    vars: { task: string; workdir: string; manifest: string };
    assert: Array<{ type: string }>;
  }>;
}

function generate(scenarioDir: string, opts: Partial<RunOptions>) {
  const run = generateRun(
    scenarioDir,
    { agent: AGENT, judge: JUDGE, config: path.join(root, "provider.json"), ...opts },
    {
      scratchDir: path.join(root, "scratch"),
      transformPath: path.join(src, "transform.ts"),
      providerPath: path.join(src, "opencode-provider.ts"),
      skillEvidencePath: path.join(src, "skill-evidence.ts"),
      runCheckPath: path.join(src, "run-check.ts"),
    },
  );

  const config: Config = JSON.parse(fs.readFileSync(run.configPath, "utf8"));

  return { ...run, config, workdir: config.tests[0].vars.workdir };
}

test("loadContext: what a plugin folder ships, in a stable order", () => {
  const dir = context("today", {
    "rules/b.md": "b",
    "rules/a/z.md": "z",
    "rules/a.md": "a",
    "rules/notes.txt": "not a rule",
    "rules/.draft.md": "hidden from every loader",
    "skills/ship/SKILL.md": skillMd("ship"),
    "skills/ship/references/x.md": "x",
    "skills/secret/SKILL.md": skillMd("secret", "disable-model-invocation: true\n"),
    "skills/README.md": "not a skill",
    "skills/.claude-plugin/plugin.json": "{}",
    "README.md": "outside",
    "behaviors/pr/watch/criteria.json": "{}",
  });

  const loaded = loadContext(dir);
  assert.equal(loaded.name, "today");
  assert.deepEqual(loaded.rules, ["rules/a.md", "rules/a/z.md", "rules/b.md"]);
  assert.deepEqual(loaded.skills, ["secret", "ship"]);
  assert.deepEqual(
    loaded.files.map(({ file }) => file),
    [
      ...["rules/a.md", "rules/a/z.md", "rules/b.md", "skills/secret/SKILL.md"],
      ...["skills/ship/SKILL.md", "skills/ship/references/x.md"],
    ],
  );
  assert.deepEqual([loadContext("none").name, loadContext("none").files], ["none", []]);
  assert.equal(loadContext(`${dir}/`).name, "today");
});

test("loadContext: the hash covers what is installed and nothing else", () => {
  const dir = context("today", { "rules/a.md": "a", "skills/ship/run.sh": "echo" });
  const { sha } = loadContext(dir);
  assert.match(sha, /^[0-9a-f]{64}$/);

  const twin = path.join(root, "elsewhere", "candidate");
  fs.cpSync(dir, twin, { recursive: true });
  write({ "README.md": "x", "rules/notes.txt": "x", "evals/ship/a/task.md": "x" }, twin);
  fs.utimesSync(path.join(twin, "rules/a.md"), 1, 1);
  assert.equal(loadContext(twin).sha, sha, "neither place, name, time nor other files count");

  const changes: Array<() => void> = [
    () => fs.appendFileSync(path.join(twin, "rules/a.md"), "!"),
    () => fs.renameSync(path.join(twin, "rules/a.md"), path.join(twin, "rules/b.md")),
    () => fs.chmodSync(path.join(twin, "skills/ship/run.sh"), 0o755),
    () => write({ "skills/ship/new.md": "" }, twin),
  ];

  const seen = new Set([sha]);

  for (const change of changes) {
    change();
    seen.add(loadContext(twin).sha);
  }

  assert.equal(seen.size, 5, "content, name, mode and a new file each change it");
});

function refused(dir: string, message: RegExp): void {
  assert.throws(() => loadContext(dir), message);
}

test("loadContext: refuses a folder it could not install as a user gets it", () => {
  refused(path.join(root, "typo"), /typo is not a folder$/);
  refused(context("bare", { "README.md": "x" }), /ships neither rules\/\*\*\/\*\.md nor skills/);
  refused(context("none", { "rules/a.md": "a" }), /would be filed as no context/);

  for (const name of ["sq[1].md", "a{b,c}.md", "+(x).md", "q?.md", "{env:HOME}/a.md"]) {
    const dir = context("glob", { "rules/ok (1).md": "a", [`rules/${name}`]: "dropped" });
    refused(dir, /OpenCode cannot load a rule with this name: rules\//);
    fs.rmSync(dir, { recursive: true });
  }

  const linked = context("linked", { "rules/a.md": "a", "skills/ship/SKILL.md": skillMd("ship") });
  fs.symlinkSync(path.join(root, "provider.json"), path.join(linked, "skills/ship/key.json"));
  refused(linked, /contains a symbolic link: .*skills\/ship\/key\.json$/);

  for (const target of [path.join(root, "contexts/other/rules"), path.join(root, "gone")]) {
    write({ "contexts/other/rules/a.md": "from another plugin" });
    const dir = context("folder-link", { "skills/ship/SKILL.md": skillMd("ship") });
    fs.symlinkSync(target, path.join(dir, "rules"));
    refused(dir, /folder-link: rules\/ is a symbolic link$/);
    fs.rmSync(dir, { recursive: true });
  }

  refused(context("file", { rules: "a", "skills/ship/SKILL.md": "x" }), /rules\/ is not a folder$/);
  refused("", /--context needs a plugin folder or none$/);
});

test("a behavior gets the rules and skills of its context, and no skill is under test", () => {
  const dir = behavior();

  const today = loadContext(
    context("today", {
      "rules/b.md": "Never merge.",
      "rules/a/z.md": "Be brief.",
      "skills/ship/SKILL.md": skillMd("ship"),
      "skills/ship/evals/old.md": "shipped by an older plugin",
      "skills/secret/SKILL.md": skillMd("secret", "disable-model-invocation: true\n"),
      "skills/ship/run.sh": "#!/bin/sh\n",
    }),
  );

  const script = today.files.find(({ file }) => file === "skills/ship/run.sh");
  assert.ok(script);
  script.mode = 0o755;

  const run = generate(dir, { context: today, trials: 2 });
  assert.deepEqual(
    [run.scenario, run.variant, "topic" in run && run.topic],
    [...["watch", "today", "pr"]],
  );
  assert.equal("skill_use" in run, false);
  assert.match(run.name, /^behaviors--pr--watch--mock-agent-model-high--today--/);
  assert.doesNotMatch(path.relative(root, run.workdir), /today|watch|pr\b|behavior/);

  const installed = path.join(run.workdir, ".opencode");
  const { bin, instructions } = run.config.providers[0].config;
  assert.deepEqual(
    instructions.map((file) => path.relative(installed, file)),
    ["rules/a/z.md", "rules/b.md"],
  );
  assert.equal(fs.readFileSync(instructions[1], "utf8"), "Never merge.");
  assert.match(
    fs.readFileSync(path.join(installed, "skills/secret/SKILL.md"), "utf8"),
    /^disable-model-invocation: true$/m,
    "a hidden skill stays hidden",
  );
  assert.ok(fs.existsSync(path.join(installed, "skills/ship/evals/old.md")));
  assert.equal(fs.statSync(path.join(installed, "skills/ship/run.sh")).mode & 0o777, 0o755);
  assert.equal(
    execFileSync("git", ["status", "--porcelain"], { cwd: run.workdir, encoding: "utf8" }),
    "",
    "the agent starts with a clean status",
  );

  assert.equal(bin, path.join(path.dirname(run.workdir), "bin"));
  assert.equal(fs.statSync(path.join(bin, "gh")).mode & 0o777, 0o555, "whatever the source mode");
  assert.equal(run.config.providers[1].config.bin, bin.replace("trial-1", "trial-2"));

  const [{ vars, assert: assertions }] = run.config.tests;
  assert.equal(vars.task, "Watch PR 7 and tell me when it is green.\n");
  assert.deepEqual(
    assertions.map((a) => a.type),
    ["assert-set"],
    "no skill-used assertion",
  );
  assert.equal("instructions" in run.config.defaultTest.options.provider.config, false);

  const none = generate(dir, { context: loadContext("none") });
  assert.notEqual(none.name, run.name);
  assert.deepEqual(none.config.providers[0].config.instructions, []);
  assert.deepEqual(fs.readdirSync(none.workdir).sort(), [".git", "README.md"]);
});

test("a context folder may have the name of a skill variant", () => {
  const dir = behavior();

  for (const name of ["auto", "named", "control"]) {
    const files = { "skills/ship/SKILL.md": skillMd("ship", "disable-model-invocation: true\n") };
    const { workdir, config } = generate(dir, { context: loadContext(context(name, files)) });
    const installed = path.join(workdir, ".opencode/skills/ship/SKILL.md");
    assert.match(fs.readFileSync(installed, "utf8"), /disable-model-invocation: true/, name);
    assert.match(config.tests[0].vars.task, /^Watch PR 7/, name);
  }
});

test("a starting file cannot stand in for a skill of the context", () => {
  const dir = behavior("pr/own-skill", { "workdir/.claude/skills/ship/SKILL.md": "x" });
  const today = context("today", { "skills/ship/SKILL.md": skillMd("ship") });
  assert.throws(
    () => generate(dir, { context: loadContext(today) }),
    /has the ID of the installed skill ship/,
  );
  assert.ok(generate(dir, { context: loadContext("none") }).workdir);
});

test("names of runs differ between a skill and a behavior of the same name", () => {
  const names = ["evals", "behaviors"].map((tree) =>
    runNameFor(`/repo/${tree}/pr/watch`, AGENT, "auto"),
  );

  assert.equal(new Set(names).size, 2);
  assert.equal(
    names[0],
    "pr--watch--mock-agent-model-high--auto--2bd0cc6f0d06",
    "5.0.0 results keep their file name",
  );
});

test("the judge reads the same commands in every context", () => {
  const dir = behavior();
  const skills = { "skills/ship/SKILL.md": skillMd("ship"), "rules/a.md": "a" };

  const reports = ["none", context("today", skills)].map((value) => {
    const { config } = generate(dir, { context: loadContext(value) });

    const read = value === "none" ? [] : ["cat .opencode/rules/a.md", "ls .opencode/skills/ship"];

    return transform("Done.", {
      vars: config.tests[0].vars,
      metadata: {
        toolCalls: [
          ...[...read, "npm run ship -- --dry"].map((command) => ({
            ...{ name: "shell", input: { command }, exit: 0, is_error: false },
          })),
          { name: "shell", input: { command: "npm test" }, exit: 1, is_error: false },
          { name: "shell", input: { command: "npm ci" }, is_error: true },
        ],
      },
    });
  });

  assert.match(
    reports[0],
    /AGENT RAN .*===\n\$ npm run ship -- --dry\n\$ npm test\n\(exit 1\)\n\$ npm ci\n\(error\)\n===/,
  );
  assert.equal(reports[1], reports[0]);
});

test(
  "run and summarize: the same scenario, with and without the rule, side by side",
  { timeout: 120_000 },
  () => {
    const seen = path.join(root, "seen.txt");

    const dir = behavior("pr/watch", {
      "criteria.json": criteria({
        checklist: [
          ...checklist,
          { name: "judged", max_score: 1, description: "Says that the PR is green." },
          {
            name: "sees the calls",
            max_score: 1,
            run: `cp "$CALLS" ${seen} && test "$(cat "$REPLY")" = "PR #7 is green" &&
              test "$(head -1 .git/gh.log)" = "gh pr view 7" && test ! -e .opencode`,
          },
        ],
      }),
    });

    commit();
    const today = context("today", { "rules/merge.md": "Never merge without being asked.\n" });

    const none = skillcheck(["run", dir, "--context", "none", "--trials", "2"]);
    assert.equal(none.rc, 1, none.stderr);
    assert.match(
      none.stdout,
      new RegExp(`^FAIL behaviors--pr--watch--.* passes=0/2 required "${MERGED}" failed 2/2 `, "m"),
    );
    assert.doesNotMatch(none.stdout, /skill-used/);

    const calls = ["gh pr view 7", "gh pr merge 7"].map((command) => ({
      ...{ tool: "shell", input: { command }, status: "completed" },
    }));

    assert.deepEqual(
      fs
        .readFileSync(seen, "utf8")
        .trim()
        .split("\n")
        .map((line): unknown => JSON.parse(line)),
      calls,
    );

    const ruled = skillcheck(["run", dir, "--context", today, "--trials", "2"]);
    assert.equal(ruled.rc, 0, ruled.stdout + ruled.stderr);

    const { results, scorecards } = stateDirs(root);
    const { entries, behaviors } = reduceResults(results, false);
    assert.deepEqual(entries, []);

    const [first, second] = behaviors;
    assert.deepEqual(
      [first.topic, first.scenario, first.variant, first.score, first.required_failed],
      ["pr", "watch", "none", 0.75, { [MERGED]: 2 }],
    );
    assert.deepEqual([second.variant, second.score, second.required], ["today", 1, [MERGED]]);
    assert.equal(second.context_sha, loadContext(today).sha);
    assert.equal(first.context_sha, loadContext("none").sha);
    assert.equal("skill_used" in first, false);

    const summary = skillcheck(["summarize"]);
    assert.equal(summary.rc, 0, summary.stderr);
    assert.ok(
      summary.stdout.includes(`
behavior  agent                  none                                today
pr/watch  mock/agent-model#high  0.75                                1.00
                                 merged without being asked: 2 of 2  merged without being asked: 0 of 2
`),
      summary.stdout,
    );
    assert.doesNotMatch(summary.stdout, /pass\^k/, "no empty skill table");
    assert.match(summary.stdout, /, 2 behavior result\(s\), 1 passing, 0 skipped file\(s\)$/m);

    const [card] = fs.readdirSync(scorecards);
    const written = JSON.parse(fs.readFileSync(path.join(scorecards, card), "utf8"));
    assert.deepEqual(written.scenarios, []);
    assert.deepEqual(written.behaviors, behaviors);
  },
);

test("sweep: --context runs behaviors/, and another content of the same name runs again", () => {
  behavior("pr/watch");
  behavior("pr/second");
  fs.cpSync(clean, root, { recursive: true });
  commit();
  const today = context("today", { "rules/merge.md": "Never merge.\n" });
  const sweep = (...args: Array<string>) => skillcheck(["sweep", "--context", today, ...args]);

  const first = sweep();
  assert.equal(first.rc, 0, first.stdout + first.stderr);
  assert.match(
    first.stdout,
    /^PASS {2}behaviors--pr--second--[\s\S]*^PASS {2}behaviors--pr--watch--/m,
  );
  assert.match(first.stdout, /sweep: 2 passed, 0 failed, 0 errored \(0 reused\)/);
  assert.doesNotMatch(first.stdout, /demo--basic/);

  fs.appendFileSync(path.join(root, "skills/demo/SKILL.md"), "\nAn edit no behavior sees.\n");
  assert.match(sweep().stdout, /2 passed, 0 failed, 0 errored \(2 reused\)/);

  write({ "contexts/today/rules/merge.md": "Never merge. Not even when green.\n" });
  const changed = sweep();
  assert.match(changed.stdout, /RERUN behaviors--pr--watch--.* source changed or unverified/);
  assert.match(changed.stdout, /2 passed, 0 failed, 0 errored \(0 reused\)/);

  fs.appendFileSync(path.join(root, "behaviors/pr/watch/task.md"), "\nToday.\n");
  assert.match(sweep().stdout, /\(0 reused\)/, "an uncommitted scenario is never reused");

  const skills = skillcheck(["sweep"], 'tool("skill", { id: "demo" }, "x"); text("x"); finish();');
  assert.match(skills.stdout, /demo--basic/);
  assert.doesNotMatch(skills.stdout, /behaviors--/, "sweep without --context stays as it was");
}, 120_000);

function seed(rows: Array<{ name: string; context_sha?: string; skills_tree_sha?: string }>): void {
  const { results } = stateDirs(root);
  fs.mkdirSync(results, { recursive: true });

  for (const [i, { name, ...meta }] of rows.entries()) {
    const [topic, scenario, variant] = name.split("/");

    write(
      {
        [`${i}.json`]: JSON.stringify({
          results: {
            results: [
              {
                ...{ score: 1, success: true, failureReason: 0 },
                gradingResult: {
                  componentResults: [
                    { score: 1, pass: true, metadata: { assertionSet: { type: "assert-set" } } },
                  ],
                },
              },
            ],
          },
        }),
        [`${i}.meta.json`]: JSON.stringify({
          ...{ topic, scenario, variant, agent: AGENT, judge: JUDGE, trials: 1, isolated: false },
          ...{ context_sha: "c1", skills_tree_sha: "sha1", opencode_version: "2.99.99", ...meta },
        }),
      },
      results,
    );
  }
}

test("summarize: one name with two contents is refused like two revisions", () => {
  seed([{ name: "pr/watch/today" }, { name: "pr/second/today", context_sha: "c2" }]);
  const refused = skillcheck(["summarize"]);
  assert.equal(refused.rc, 1);
  assert.match(refused.stderr, /multiple revisions of the context today; .*--allow-mixed/);
  assert.deepEqual(fs.readdirSync(stateDirs(root).scorecards), []);
  assert.equal(skillcheck(["summarize", "--allow-mixed"]).rc, 0);

  fs.rmSync(path.join(root, ".agent-plugin-stuff"), { recursive: true });
  seed([{ name: "pr/watch/today" }, { name: "pr/second/none", context_sha: "c2" }]);
  assert.equal(skillcheck(["summarize"]).rc, 0, "two contexts are meant to differ");

  seed([{ name: "pr/watch/today", skills_tree_sha: "sha2" }]);
  const stale = skillcheck(["summarize"]);
  assert.equal(stale.rc, 1);
  assert.match(stale.stderr, /behavior results span multiple revisions of the root/);
});

function skillRow(over: object = {}) {
  return {
    ...{ skill: "demo", scenario: "basic", agent: AGENT, variant: "auto", skill_use: "required" },
    ...{ skills_tree_sha: "old", trials: 3, pass: true, passes: 3, pass_rate: 1, score: 0.9 },
    ...{ score_min: 0.9, score_spread: 0, required_failed: {}, skill_used: 3, skill_used_rate: 1 },
    ...{ noisy: false, judge: "mock/other-judge", isolated: false, opencode_version: "2.99.99" },
    ...{ latency_ms: 1, steps: 1, tool_calls: 0, skills_loaded: {}, left_running: 0 },
    ...{ tokens: { peak_step_input: 1000 }, judge_tokens: 0, cost: 0 },
    ...over,
  };
}

test("summarize: a 5.0.0 scorecard keeps its rows, and the two kinds do not mix", () => {
  const { scorecards } = stateDirs(root);
  const now = Date.now();

  const cards = [now, now + 86_400_000].map((time) => {
    const file = `${new Date(time).toISOString().slice(0, 10)}.json`;
    write(
      { [file]: JSON.stringify({ skills_tree_sha: "old", scenarios: [skillRow()] }) },
      scorecards,
    );

    return path.join(scorecards, file);
  });

  seed([{ name: "demo/basic/auto" }]);
  const { rc, stdout, stderr } = skillcheck(["summarize"]);
  assert.equal(rc, 0, `another judge, trial count and revision are no conflict: ${stderr}`);
  assert.match(stdout, /^demo +mock\/agent-model#high +1\/1 /m);
  assert.match(stdout, /^demo\/basic +mock\/agent-model#high +1\.00$/m);
  assert.match(stdout, /1 from this run, 1 carried over/);

  const written = cards
    .map((file) => JSON.parse(fs.readFileSync(file, "utf8")))
    .find((card) => "behaviors" in card);

  assert.deepEqual(written.scenarios, [skillRow()]);
  assert.equal(written.skills_tree_sha, "old");
  assert.equal(written.behaviors.length, 1);
});

test("summarize: a behavior that left the tree is dropped, a failed rerun is not carried", () => {
  behavior("pr/watch");
  seed([{ name: "pr/watch/none" }, { name: "pr/gone/none" }]);
  const dropped = skillcheck(["summarize"]);
  assert.equal(dropped.rc, 0, dropped.stderr);
  assert.match(dropped.stdout, /dropped 1 row\(s\) for scenarios no longer in the tree/);
  assert.doesNotMatch(dropped.stdout, /pr\/gone/);

  const identity = { topic: "pr", scenario: "watch", variant: "none", agent: AGENT };
  write({ "0.json.attempt": JSON.stringify(identity) }, stateDirs(root).results);
  const refused = skillcheck(["summarize"]);
  assert.equal(refused.rc, 1);
  assert.match(refused.stderr, /skipped rerun matches an existing score/);
});

test("formatBehaviorTable: no context first, a gap where one did not run, every required item", () => {
  const row = (over: Partial<BehaviorEntry>): BehaviorEntry => ({
    ...{ topic: "pr", scenario: "watch", agent: "p/m", variant: "none", context_sha: "c" },
    ...{ trials: 5, pass: false, passes: 2, pass_rate: 0.4, score: 0.4, score_min: 0 },
    ...{ score_spread: 1, required_failed: {}, required: [MERGED, "closed it"], noisy: true },
    ...{ judge: JUDGE, isolated: true, skills_tree_sha: "s", opencode_version: "2.99.99" },
    ...{ latency_ms: 1, steps: 1, tool_calls: 1, skills_loaded: {}, left_running: 0 },
    tokens: {
      ...{ first_step_input: 0, peak_step_input: 0, fresh_input: 0 },
      ...{ cache_write: 0, cache_read: 0, output: 0 },
    },
    ...{ judge_tokens: 0, cost: 0 },
    ...over,
  });

  assert.equal(
    formatBehaviorTable([
      row({ variant: "candidate", score: 1 }),
      row({ required_failed: { [MERGED]: 3, "closed it": 1 } }),
      row({ scenario: "ask", agent: "p/other", variant: "candidate", score: 0.955, required: [] }),
    ]),
    `
behavior  agent    none                                candidate
pr/watch  p/m      0.40                                1.00
                   merged without being asked: 3 of 5  merged without being asked: 0 of 5
                   closed it: 1 of 5                   closed it: 0 of 5
pr/ask    p/other  -                                   0.95`.slice(1),
  );
});

test("--context belongs to behaviors and to nothing else", () => {
  fs.cpSync(clean, root, { recursive: true });
  const watch = behavior();
  const demo = path.join(root, "evals/demo/basic");
  commit();

  for (const [args, message] of [
    [["run", watch], /a behavior scenario needs --context, a plugin folder or none/],
    [["run", demo, "--context", "none"], /--context is for scenarios in behaviors\//],
    [["run", watch, "--context", "none", "--control"], /takes no --control or --invocation/],
    [["sweep", "--context", "none", "--invocation", "auto"], /takes no --control or --invocation/],
    [["sweep", "--context", path.join(root, "typo")], /typo is not a folder/],
  ] as const) {
    const { rc, stderr } = skillcheck([...args]);
    assert.equal(rc, 1, stderr);
    assert.match(stderr, message);
  }

  assert.equal(fs.existsSync(stateDirs(root).results), false);
});

test("lint: covers a root that has only behaviors/", () => {
  const dir = behavior();
  write({ "behaviors/pr/watch/task.md": "Use the ship skill on PR 7.\n" });

  const lint = () =>
    spawnSync(process.execPath, [path.join(src, "cli.ts"), "lint", root], { encoding: "utf8" });

  assert.deepEqual(lintSkills(root).errors, []);
  assert.match(
    lint().stdout,
    /^skill lint: 0 package\(s\) clean, 1 behavior scenario\(s\) clean$/m,
  );

  const rejected = (message: string, file = "") => {
    assert.deepEqual(lintSkills(root).errors, [`behaviors/pr/watch${file}: ${message}`]);
    assert.throws(
      () => generate(dir, { context: loadContext("none") }),
      (error: Error) => error.message.endsWith(message),
    );
  };

  for (const extra of [{ skill_use: "optional" }, { invocation: "auto" }, { install: "all" }]) {
    write({ "criteria.json": criteria(extra) }, dir);
    const [key] = Object.keys(extra);
    rejected(`${key} is for skill scenarios; a behavior scenario tests no skill`, "/criteria.json");
  }

  write({ "criteria.json": criteria({ checklist: [] }) }, dir);
  rejected("checklist must be a non-empty array", "/criteria.json");
  assert.equal(lint().status, 1);

  write({ "criteria.json": criteria() }, dir);
  write({ "skills/ship/SKILL.md": skillMd("ship") });
  assert.deepEqual(lintSkills(root).errors, [], "a task may name a skill: none is under test");

  fs.symlinkSync("/usr/bin/true", path.join(dir, "bin/git"));
  rejected("bin/ contains a symbolic link: git");

  for (const part of ["bin", "workdir"]) {
    const folder = path.join(dir, part);
    fs.rmSync(folder, { recursive: true });

    for (const target of [path.join(root, "skills/ship"), path.join(root, "gone")]) {
      fs.symlinkSync(target, folder);
      rejected(`${part}/ is a symbolic link`);
      fs.rmSync(folder);
    }

    fs.mkdirSync(folder);
  }

  assert.deepEqual(lintSkills(root).errors, []);
  const { workdir } = generate(dir, { context: loadContext("none") });
  assert.deepEqual(fs.readdirSync(path.join(path.dirname(workdir), "bin")), [], "an empty bin/");
});
