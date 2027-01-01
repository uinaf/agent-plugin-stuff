import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vite-plus/test";
import {
  aggregateTrials,
  classifyResult,
  formatSkillTable,
  formatStats,
  liveScenarios,
  parseArgs,
  reduceResults,
  runConfigOf,
  runOptions,
  stateDirs,
  summarizeSkills,
} from "../src/cli.ts";
import type { ScorecardEntry } from "../src/cli.ts";
import {
  generateRun,
  linkedSiblings,
  loadScenario,
  locate,
  materialize,
  runNameFor,
} from "../src/scenario.ts";
import type { RunOptions, Variant } from "../src/scenario.ts";
import { lintSkills } from "../src/lint.ts";
import { restoreStart } from "../src/repository.ts";
import { AGENT, fakeOpencode, JUDGE, KEY, providerConfig } from "./opencode.ts";

const here = import.meta.dirname;
const cli = path.join(here, "..", "src", "cli.ts");
const scenario = path.join(here, "fixtures", "clean", "evals", "demo", "basic");

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `skillcheck-${prefix}-`));
}

function runCli(args: Array<string>, env?: NodeJS.ProcessEnv) {
  const r = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });

  return { rc: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

function generate(dir: string, opts: Partial<RunOptions> = {}, scenarioDir = scenario) {
  const run = generateRun(
    scenarioDir,
    { agent: AGENT, judge: JUDGE, config: path.join(dir, "provider.json"), ...opts },
    {
      scratchDir: path.join(dir, "scratch"),
      transformPath: path.join(here, "..", "src", "transform.ts"),
      providerPath: path.join(here, "..", "src", "opencode-provider.ts"),
      skillEvidencePath: path.join(here, "..", "src", "skill-evidence.ts"),
      runCheckPath: path.join(here, "..", "src", "run-check.ts"),
    },
  );

  const config = JSON.parse(fs.readFileSync(run.configPath, "utf8"));
  const workdir: string = config.tests[0].vars.workdir;
  const skills = path.join(workdir, ".opencode", "skills");

  return {
    ...run,
    config,
    workdir,
    installed: fs.existsSync(skills) ? fs.readdirSync(skills).sort() : [],
  };
}

function row(checklist: number, skillUsed: boolean, extra: object = {}) {
  const pass = checklist >= 0.7 && skillUsed;

  return {
    score: (checklist + (skillUsed ? 1 : 0)) / 2,
    success: pass,
    failureReason: pass ? 0 : 1,
    latencyMs: 1000,
    tokenUsage: { total: 100, assertions: { total: 50 } },
    gradingResult: {
      componentResults: [
        {
          score: checklist,
          pass: checklist >= 0.7,
          metadata: { assertionSet: { type: "assert-set" } },
        },
        { score: 1, pass: true, assertion: { type: "llm-rubric", weight: 1 } },
        { score: skillUsed ? 1 : 0, pass: skillUsed, assertion: { type: "skill-used" } },
      ],
    },
    ...extra,
  };
}

test("aggregateTrials: pass^k, pass rate, mean, min, spread, skill-used rate", () => {
  const s = aggregateTrials([
    { score: 0.49, pass: false, skillUsed: true },
    { score: 0.99, pass: true, skillUsed: true },
    { score: 0.9, pass: false, skillUsed: false },
  ]);

  assert.deepEqual(s, {
    trials: 3,
    pass: false,
    passes: 1,
    pass_rate: 0.3333,
    score: 0.7933,
    score_min: 0.49,
    score_spread: 0.5,
    required_failed: {},
    skill_used: 2,
    skill_used_rate: 0.6667,
    noisy: true,
  });
});

const trialOf = (score: number, pass: boolean) => ({ score, pass, skillUsed: true });

test("aggregateTrials: noise is a pass/fail mix or a spread of at least 0.2", () => {
  assert.equal(aggregateTrials([trialOf(0.9, true), trialOf(0.95, true)]).noisy, false);
  assert.equal(aggregateTrials([trialOf(0.72, true), trialOf(0.68, false)]).noisy, true);
  assert.equal(aggregateTrials([trialOf(0.5, false), trialOf(0.7, false)]).noisy, true);
  assert.equal(aggregateTrials([trialOf(0.5, false), trialOf(0.69, false)]).noisy, false);
  assert.equal(aggregateTrials([trialOf(0.5, false), trialOf(0.69996, false)]).noisy, false);
  assert.equal(aggregateTrials([trialOf(0.1, false)]).noisy, false);
  const stable = aggregateTrials([trialOf(0.9, true), trialOf(0.9, true), trialOf(0.9, true)]);
  assert.equal(stable.pass, true);
  assert.equal(stable.score_spread, 0);
  assert.throws(() => aggregateTrials([]), /zero trials/);
});

test("formatStats: one trial keeps the single-score line, k trials show the spread", () => {
  assert.equal(
    formatStats(aggregateTrials([{ score: 0.8, pass: true, skillUsed: true }])),
    "score=0.8000",
  );

  const many = Array.from({ length: 20_000 }, (_, i) => ({
    score: 0.5,
    pass: i === 0,
    skillUsed: true,
  }));

  assert.match(formatStats(aggregateTrials(many)), /passes=1\/20000 skill-used=20000\/20000/);
  assert.equal(
    formatStats(
      aggregateTrials([
        { score: 0.49, pass: false, skillUsed: true },
        { score: 0.99, pass: true, skillUsed: true },
      ]),
    ),
    "score=0.7400 min=0.4900 spread=0.5000 pass^2=no passes=1/2 skill-used=2/2 NOISY",
  );

  const vetoed = { ...trialOf(0.9, false), failedRequired: ["tests pass", "tests pass"] };
  assert.equal(formatStats(aggregateTrials([vetoed])), 'score=0.9000 required "tests pass" failed');
  assert.match(
    formatStats(aggregateTrials([vetoed, trialOf(0.9, true), vetoed])),
    / passes=1\/3 skill-used=3\/3 required "tests pass" failed 2\/3 NOISY$/,
  );
});

test("classifyResult: each row is a trial scored on its weighted checklist", () => {
  const verdict = classifyResult({
    results: {
      results: [row(0.85, true), row(0.9, false)],
      stats: { successes: 1, failures: 1, errors: 0 },
    },
  });

  assert.deepEqual(verdict, {
    trials: [
      { score: 0.85, pass: true, skillUsed: true },
      { score: 0.9, pass: false, skillUsed: false },
    ],
  });
});

test("classifyResult: one errored trial errors the scenario and names the trial", () => {
  const verdict = classifyResult({
    results: {
      results: [
        row(0.85, true),
        { score: 0, success: false, failureReason: 2, error: "rate limited (429)" },
      ],
      stats: { successes: 1, failures: 0, errors: 1 },
    },
  });

  assert.deepEqual(verdict, { error: "trial 2: rate limited (429)" });
});

test("classifyResult: missing trials or assertion components are errors, not grades", () => {
  const three = { results: { results: [row(0.9, true), row(0.9, true)] } };
  assert.deepEqual(classifyResult(three, 3), { error: "promptfoo returned 2 of 3 trials" });
  const bare = { results: { results: [{ score: 0.9, success: true, failureReason: 0 }] } };
  assert.match((classifyResult(bare) as { error: string }).error, /no checklist or skill-used/);
});

const measured = (input: number, steps: number) => ({
  cost: input / 1000,
  response: {
    metadata: {
      toolCalls: Array.from({ length: steps - 1 }, () => ({})),
      skills: steps === 4 ? ["demo", "near"] : ["demo"],
      usage: {
        steps,
        first_step_input: input,
        peak_step_input: input * 2,
        fresh_input: input,
        cache_write: input * 3,
        cache_read: input * 4,
        output: 10,
      },
    },
  },
});

test("reduceResults: a k-trial result becomes one row of means per trial", () => {
  const dir = tmp("reduce-trials");

  try {
    fs.writeFileSync(
      path.join(dir, "demo--basic.json"),
      JSON.stringify({
        results: {
          results: [
            row(0.8, true, measured(1000, 2)),
            row(0.6, true, measured(2000, 4)),
            row(0.9, true, measured(4500, 5)),
          ],
        },
      }),
    );
    fs.writeFileSync(
      path.join(dir, "demo--basic.meta.json"),
      JSON.stringify({
        skills_tree_sha: "sha1",
        skill: "demo",
        scenario: "basic",
        agent: AGENT,
        variant: "auto",
        skill_use: "required",
        judge: JUDGE,
        trials: 3,
        isolated: true,
        opencode_version: "2.99.99",
      }),
    );
    const [e] = reduceResults(dir, false).entries;
    assert.deepEqual(e, {
      skill: "demo",
      scenario: "basic",
      agent: AGENT,
      variant: "auto",
      skill_use: "required",
      skills_tree_sha: "sha1",
      trials: 3,
      pass: false,
      passes: 2,
      pass_rate: 0.6667,
      score: 0.7667,
      score_min: 0.6,
      score_spread: 0.3,
      required_failed: {},
      skill_used: 3,
      skill_used_rate: 1,
      noisy: true,
      judge: JUDGE,
      isolated: true,
      opencode_version: "2.99.99",
      latency_ms: 1000,
      steps: 3.6667,
      tool_calls: 2.6667,
      skills_loaded: { demo: 3, near: 1 },
      left_running: 0,
      tokens: {
        first_step_input: 2500,
        peak_step_input: 5000,
        fresh_input: 2500,
        cache_write: 7500,
        cache_read: 10_000,
        output: 10,
      },
      judge_tokens: 50,
      cost: 2.5,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const scored = (
  scenario: string,
  variant: Variant,
  score: number,
  peak: number,
  over: Partial<ScorecardEntry> = {},
): ScorecardEntry => ({
  skill: "a",
  scenario,
  agent: AGENT,
  variant,
  skill_use: "required",
  skills_tree_sha: "sha1",
  ...aggregateTrials([{ score, pass: score >= 0.7, skillUsed: variant !== "control" }]),
  judge: JUDGE,
  isolated: false,
  opencode_version: "2.99.99",
  latency_ms: 0,
  steps: 1,
  tool_calls: 0,
  skills_loaded: {},
  left_running: 0,
  tokens: {
    first_step_input: 0,
    peak_step_input: peak,
    fresh_input: 0,
    cache_write: 0,
    cache_read: 0,
    output: 0,
  },
  judge_tokens: 0,
  cost: 0,
  ...over,
});

test("summarizeSkills: variants side by side over the scenarios they share", () => {
  const near = { skill_use: "forbidden" } as const;

  const rows = summarizeSkills([
    scored("one", "control", 0.4, 9000),
    scored("one", "named", 0.9, 15_000),
    scored("one", "auto", 0.8, 14_000),
    scored("two", "control", 0.8, 11_000),
    scored("two", "named", 1, 17_000),
    scored("two", "auto", 0.6, 11_001, { skill_used_rate: 0, noisy: true }),
    scored("only-auto", "auto", 0.1, 90_000),
    scored("elsewhere", "auto", 0.9, 90_000, { skill_use: "optional", skill_used_rate: 0 }),
    scored("near", "control", 0.9, 90_000, near),
    scored("near", "auto", 0.9, 90_000, { ...near, skill_used_rate: 0.3333 }),
    scored("near-2", "auto", 0.9, 90_000, { ...near, skill_used_rate: 0 }),
    scored("one", "auto", 0.9, 12_000, { agent: "mock/other" }),
  ]);

  assert.deepEqual(rows, [
    {
      skill: "a",
      agent: AGENT,
      results: 8,
      passing: 6,
      compared: 2,
      score: { control: 0.6, named: 0.95, auto: 0.7 },
      peak: { control: 10_000, named: 16_000, auto: 12_500.5 },
      load_rate: 0.6667,
      redundant_load_rate: 0.1667,
      noisy: 1,
      no_lift: ["two"],
    },
    {
      skill: "a",
      agent: "mock/other",
      results: 1,
      passing: 1,
      compared: 1,
      score: { auto: 0.9 },
      peak: { auto: 12_000 },
      load_rate: 1,
      redundant_load_rate: null,
      noisy: 0,
      no_lift: [],
    },
  ]);

  assert.equal(
    formatSkillTable(rows),
    `
                                                score                 peak context
skill  agent                  pass^k  compared  control  named  auto  control       named  auto   loaded  redundant  noisy
a      mock/agent-model#high  6/8     2         0.60     0.95   0.70  10000         16000  12501  0.67    0.17       1
a      mock/other             1/1     1         -        -      0.90  -             -      12000  1.00    -          0`.slice(
      1,
    ),
  );

  const apart = summarizeSkills([scored("one", "control", 0.4, 1), scored("two", "auto", 0.9, 1)]);
  assert.deepEqual([apart[0].compared, apart[0].score], [0, {}], "nothing shared, no comparison");
});

const runOpts = (...argv: Array<string>) =>
  runOptions(parseArgs(["--agent", AGENT, "--judge", JUDGE, "--config", "p.json", ...argv]).flags);

test("runOptions: one trial by default, the config from --config or the environment", () => {
  assert.deepEqual(runOpts(), {
    agent: AGENT,
    judge: JUDGE,
    config: path.resolve("p.json"),
    control: false,
    trials: 1,
  });
  assert.equal(runOpts("--trials", "3").trials, 3);
  assert.throws(() => runOpts("--trials", "0"), /--trials must be a positive integer/);

  const saved = process.env.SKILLCHECK_OPENCODE_CONFIG;

  try {
    process.env.SKILLCHECK_OPENCODE_CONFIG = "/etc/skillcheck/opencode.json";
    const { flags } = parseArgs(["--agent", AGENT, "--judge", JUDGE]);
    assert.equal(runOptions(flags).config, "/etc/skillcheck/opencode.json");
    assert.equal(runOpts().config, path.resolve("p.json"), "the flag wins");
  } finally {
    if (saved === undefined) {
      delete process.env.SKILLCHECK_OPENCODE_CONFIG;
    } else {
      process.env.SKILLCHECK_OPENCODE_CONFIG = saved;
    }
  }
});

test("generateRun: k trials get k isolated workdirs, each bound to one provider", () => {
  const dir = tmp("trials-config");

  try {
    const { config } = generate(dir, { trials: 3 });
    const dirs = config.providers.map((p: { config: { dir: string } }) => p.config.dir);
    assert.equal(new Set(dirs).size, 3);

    for (const [i, t] of config.tests.entries()) {
      const label = `trial-${i + 1}`;
      assert.equal(config.providers[i].label, label);
      assert.deepEqual(t.providers, [label]);
      assert.equal(t.vars.workdir, path.join(dirs[i], "workdir"));
      assert.ok(fs.existsSync(path.join(t.vars.workdir, "note.md")));
      assert.ok(fs.existsSync(t.vars.manifest));
    }

    assert.equal(generate(dir).config.providers.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "run: every trial and judge call goes through OpenCode, end to end",
  { timeout: 60_000 },
  () => {
    const root = gitRoot();
    const log = path.join(root, "calls.jsonl");

    try {
      const run = (verdict: string) =>
        evalDemo(
          root,
          `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ model, cwd: process.cwd(), entries: fs.readdirSync("."), prompt }) + "\\n");
if (model.startsWith("mock/judge-model")) {
  ${verdict}
} else {
  tool("skill", { id: "demo" }, "body");
  fs.writeFileSync("note.md", "The deploy took eleven minutes. " + process.env.SKILLCHECK_TEST_KEY.length);
  text("Rewrote note.md");
  finish("stop", { input: 100, output: 10, cache: { read: 0, write: 900 } }, 0.25);
}`,
          "--trials",
          "2",
        );

      const passed = run(
        `text('{"reason":"ok","pass":true,"score":1}'); finish("stop", { input: 40, output: 2 });`,
      );

      assert.equal(passed.rc, 0, passed.stderr);

      const calls = fs
        .readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((l): { model: string; cwd: string; entries: Array<string>; prompt: string } =>
          JSON.parse(l),
        );

      const agents = calls.filter((c) => c.model === AGENT);
      const judges = calls.filter((c) => c.model === `${JUDGE}#low`);
      assert.equal(agents.length, 2, "one agent call per trial");
      assert.equal(judges.length, 4, "one judge call per checklist item and trial");
      assert.equal(new Set(agents.map((c) => c.cwd)).size, 2, "each trial has its own workdir");

      for (const { prompt, entries } of agents) {
        assert.match(prompt, /^Rewrite the note below/);
        assert.deepEqual(entries, [".opencode", "note.md"]);
      }

      for (const { prompt, entries } of judges) {
        assert.match(prompt, /OUTPUT FILE: note\.md[\s\S]*The deploy took eleven minutes/);
        assert.deepEqual(entries, []);
      }

      const { results } = stateDirs(root);
      const [e] = reduceResults(results, false).entries;
      assert.deepEqual(
        [e.agent, e.judge, e.variant, e.trials, e.score, e.skill_used, e.opencode_version],
        [AGENT, `${JUDGE}#low`, "auto", 2, 1, 2, "2.99.99"],
      );
      assert.deepEqual(
        [e.steps, e.tool_calls, e.tokens.peak_step_input, e.tokens.output, e.judge_tokens, e.cost],
        [1, 1, 1000, 10, 84, 0.25],
      );

      for (const file of fs.readdirSync(results)) {
        assert.equal(fs.readFileSync(path.join(results, file), "utf8").includes(KEY), false, file);
      }

      const failed = run('emit({ type: "error", error: { message: "judge down" } });');
      assert.equal(failed.rc, 2, "a failed judge call is never a score of 0");
      assert.match(failed.stderr, /ERROR .*trial 1: grading failed: opencode: judge down/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(stateDirs(root).scratch, { recursive: true, force: true });
    }
  },
);

function evalDemo(root: string, opencode: string, ...args: Array<string>) {
  return runCli(
    [
      ...["run", path.join(root, "evals/demo/basic"), "--root", root],
      ...["--agent", AGENT, "--judge", `${JUDGE}#low`, ...args],
    ],
    {
      PATH: fakeOpencode(root, opencode),
      PROMPTFOO_CONFIG_DIR: path.join(root, "promptfoo"),
      PROMPTFOO_DISABLE_TELEMETRY: "1",
      PROMPTFOO_DISABLE_UPDATE: "1",
      SKILLCHECK_OPENCODE_CONFIG: providerConfig(root),
      SKILLCHECK_TEST_KEY: KEY,
    },
  );
}

function gitRoot(secondScenario = false): string {
  const root = tmp("summary-config");
  fs.cpSync(path.join(here, "fixtures", "clean"), root, { recursive: true });

  if (secondScenario) {
    const evals = path.join(root, "evals/demo");
    fs.cpSync(path.join(evals, "basic"), path.join(evals, "second"), { recursive: true });
  }

  execFileSync("git", ["init", "--quiet", root]);
  execFileSync("git", ["add", "skills", "evals"], { cwd: root });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "fixture",
    ],
    { cwd: root },
  );

  return root;
}

function writeGraded(
  results: string,
  name: string,
  config: { agent?: string; judge?: string; trials?: number } = {},
): void {
  const [skill, scenarioName] = name.split("--");
  const { agent = AGENT, judge = JUDGE, trials = 1 } = config;
  fs.writeFileSync(
    path.join(results, `${name}.json`),
    JSON.stringify({
      results: { results: Array.from({ length: trials }, () => row(0.9, true)) },
    }),
  );
  fs.writeFileSync(
    path.join(results, `${name}.meta.json`),
    JSON.stringify({
      skills_tree_sha: "sha1",
      skill,
      scenario: scenarioName,
      agent,
      variant: "auto",
      skill_use: "required",
      judge,
      trials,
      isolated: false,
      opencode_version: "2.99.99",
    }),
  );
}

test("summarize: refuses to mix judge or trials within one agent, not across agents", () => {
  const root = gitRoot();

  try {
    const evals = path.join(root, "evals", "demo");

    for (const name of ["one", "two", "three"]) {
      fs.cpSync(path.join(evals, "basic"), path.join(evals, name), { recursive: true });
    }

    const { results, scorecards } = stateDirs(root);
    fs.mkdirSync(results, { recursive: true });
    writeGraded(results, "demo--one", { trials: 3 });
    writeGraded(results, "demo--two", { trials: 3, judge: `${JUDGE}#low` });
    const refused = runCli(["summarize", "--root", root]);
    assert.equal(refused.rc, 1);
    assert.match(refused.stderr, /multiple run configurations.*judge-model#low.*--allow-mixed/);
    assert.deepEqual(fs.readdirSync(scorecards), []);

    const allowed = runCli(["summarize", "--root", root, "--allow-mixed"]);
    assert.equal(allowed.rc, 0, allowed.stderr);
    assert.match(
      allowed.stdout,
      /demo\s+mock\/agent-model#high\s+2\/2\s+2\s+0\.90\s+0\s+1\.00\s+-\s+0/,
    );

    writeGraded(results, "demo--two", { trials: 3 });
    writeGraded(results, "demo--two--other", { agent: "mock/other", judge: `${JUDGE}#low` });
    const [card] = fs.readdirSync(scorecards);
    const across = runCli(["summarize", "--root", root]);
    assert.equal(across.rc, 0, across.stderr);
    assert.match(across.stdout, /demo\s+mock\/agent-model#high\s+2\/2\s/);
    assert.match(across.stdout, /demo\s+mock\/other\s+1\/1\s/);

    const existing = JSON.parse(fs.readFileSync(path.join(scorecards, card), "utf8"));
    existing.scenarios.push({ ...existing.scenarios[0], scenario: "three", trials: 1 });
    fs.writeFileSync(path.join(scorecards, card), JSON.stringify(existing));
    const carried = runCli(["summarize", "--root", root]);
    assert.equal(carried.rc, 1);
    assert.match(carried.stderr, /trials 1.*trials 3|trials 3.*trials 1/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function fakeSweep(root: string, env = process.env) {
  const fake = path.join(root, "fake-promptfoo.mjs");
  fs.writeFileSync(
    fake,
    `import fs from "node:fs";
const out = process.argv[process.argv.indexOf("-o") + 1];
const fail = out.includes("demo--basic--") && fs.existsSync(${JSON.stringify(path.join(root, "fail-basic"))});
const result = fail ? ${JSON.stringify(row(0.2, true))} : ${JSON.stringify(row(0.95, true))};
fs.writeFileSync(out, JSON.stringify({ results: { results: [result] } }));
`,
  );
  const preload = path.join(root, "preload.mjs");
  fs.writeFileSync(
    preload,
    `import cp from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const spawn = cp.spawnSync;
cp.spawnSync = (command, args, options) => {
  if (command !== process.execPath) return spawn(command, args, options);
  const result = spawn(command, [${JSON.stringify(fake)}, ...args.slice(1)], options);
  if (args.at(-1).includes("demo--second--") && fs.existsSync(${JSON.stringify(path.join(root, "interrupt"))})) {
    process.kill(process.pid, "SIGKILL");
  }
  return result;
};
syncBuiltinESMExports();
`,
  );

  const models = { "--agent": AGENT, "--judge": JUDGE };

  return (over: Partial<typeof models> = {}, ...args: Array<string>) =>
    spawnSync(
      process.execPath,
      [
        ...["--import", preload, cli, "sweep", "--root", root],
        ...Object.entries({ ...models, ...over }).flat(),
        ...args,
      ],
      {
        encoding: "utf8",
        env: {
          ...env,
          PATH: fakeOpencode(root),
          SKILLCHECK_OPENCODE_CONFIG: providerConfig(root),
          SKILLCHECK_TEST_KEY: KEY,
        },
      },
    );
}

test("sweep: a parent repository cannot hide edits under --root", () => {
  const root = gitRoot();
  const parent = gitRoot(true);

  try {
    const sweep = fakeSweep(root, {
      ...process.env,
      GIT_DIR: path.join(parent, ".git"),
      GIT_WORK_TREE: parent,
    });

    assert.equal(sweep().status, 0);
    assert.match(sweep().stdout, /SKIP {2}demo--basic/);
    fs.appendFileSync(path.join(root, "skills/demo/SKILL.md"), "\nChanged instructions.\n");
    fs.writeFileSync(path.join(root, "fail-basic"), "");
    const changed = sweep();
    assert.match(changed.stdout, /FAIL {2}demo--basic/);
    assert.equal(changed.status, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(parent, { recursive: true, force: true });
    fs.rmSync(stateDirs(root).scratch, { recursive: true, force: true });
  }
});

test("a scenario that cannot be prepared is an error of its own, and its old grade is gone", () => {
  const root = gitRoot(true);

  try {
    const { scenarioDir } = repositoryRoot(root);
    const sweep = fakeSweep(root);
    assert.equal(sweep().status, 0);
    const criteria = fs.readFileSync(path.join(scenarioDir, "criteria.json"));
    const orphan = path.join(root, "evals/gone/basic");

    const broken: Array<[expected: RegExp, breakIt: () => void, repair: () => void]> = [
      [
        /setup\.sh exited 3: no database/,
        () => fs.writeFileSync(path.join(scenarioDir, "setup.sh"), "echo no database >&2; exit 3"),
        () => fs.rmSync(path.join(scenarioDir, "setup.sh")),
      ],
      [
        /criteria\.json: not valid JSON/,
        () => fs.writeFileSync(path.join(scenarioDir, "criteria.json"), "{"),
        () => fs.writeFileSync(path.join(scenarioDir, "criteria.json"), criteria),
      ],
      [
        /no skill for this scenario: .*gone\/SKILL\.md is missing/,
        () => fs.cpSync(path.join(root, "evals/demo/second"), orphan, { recursive: true }),
        () => fs.rmSync(path.join(root, "evals/gone"), { recursive: true }),
      ],
    ];

    for (const [expected, breakIt, repair] of broken) {
      breakIt();
      const { status, stdout } = sweep({}, "--all");
      assert.equal(status, 2);
      assert.equal(sweep({}, "--all", "--control").status, 2, "a control needs the same scenario");
      assert.match(stdout.split("\n").find((l) => l.startsWith("ERROR")) ?? "", expected);
      assert.match(stdout, /PASS {2}demo--second/, "the sweep goes on");
      assert.match(stdout, /, 1 errored \(0 reused\), 0 skipped/);

      if (!fs.existsSync(orphan)) {
        const { entries } = reduceResults(stateDirs(root).results, false);
        assert.ok(!entries.some((e) => e.scenario === "basic"), "no old grade is left");
        const { rc, stderr } = evalDemo(root, "");
        assert.equal(rc, 2, "1 would be a graded fail");
        assert.match(stderr, expected);
      }

      repair();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(stateDirs(root).scratch, { recursive: true, force: true });
  }
});

test("sweep: resuming an interrupted sweep retains a completed failure", () => {
  const root = gitRoot(true);

  try {
    const sweep = fakeSweep(root);
    fs.writeFileSync(path.join(root, "fail-basic"), "");
    fs.writeFileSync(path.join(root, "interrupt"), "");
    const first = sweep();
    assert.equal(first.signal, "SIGKILL", first.stderr);
    assert.match(first.stdout, /FAIL {2}demo--basic/);
    const second = runNameFor(path.join(root, "evals/demo/second"), AGENT, "auto");
    const attempt = path.join(stateDirs(root).results, `${second}.json.attempt`);
    assert.ok(fs.existsSync(attempt));
    fs.rmSync(path.join(root, "interrupt"));
    fs.rmSync(path.join(root, "fail-basic"));
    const resumed = sweep();
    assert.match(resumed.stdout, /SKIP {2}demo--basic\S* \(cached FAIL/);
    assert.match(resumed.stdout, /PASS {2}demo--second/);
    assert.match(resumed.stdout, /1 passed, 1 failed, 0 errored \(1 reused\)/);
    assert.ok(!fs.existsSync(attempt));
    assert.equal(resumed.status, 1, resumed.stdout);
    const cached = sweep();
    assert.equal(cached.status, 1);
    assert.match(cached.stdout, /1 passed, 1 failed, 0 errored \(2 reused\)/);
    assert.equal(sweep({}, "--all").status, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(stateDirs(root).scratch, { recursive: true, force: true });
  }
});

test("sweep: skips a result from the same configuration and reruns a changed one", () => {
  const root = gitRoot();

  try {
    const sweep = fakeSweep(root);

    const initial = sweep();
    assert.equal(initial.status, 0, initial.stderr);
    assert.match(initial.stdout, /PASS {2}demo--basic/);

    const same = sweep();
    assert.equal(same.status, 0, same.stderr);
    assert.match(same.stdout, /SKIP {2}demo--basic/);

    const skill = path.join(root, "skills/demo/SKILL.md");
    fs.appendFileSync(skill, "\nChanged instructions.\n");
    const dirty = sweep();
    assert.equal(dirty.status, 0, dirty.stderr);
    assert.match(dirty.stdout, /PASS {2}demo--basic/);
    execFileSync("git", ["restore", "skills/demo/SKILL.md"], { cwd: root });
    assert.match(sweep().stdout, /PASS {2}demo--basic/);
    fs.appendFileSync(skill, "\nChanged instructions.\n");

    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--quiet",
        "-am",
        "update skill",
      ],
      { cwd: root },
    );
    const revised = sweep();
    assert.equal(revised.status, 0, revised.stderr);
    assert.match(revised.stdout, /PASS {2}demo--basic/);
    assert.match(sweep().stdout, /SKIP {2}demo--basic/);

    const task = path.join(root, "evals/demo/basic/task.md");
    fs.appendFileSync(task, "\nKeep it short.\n");
    assert.match(sweep().stdout, /RERUN demo--basic\S* .*source changed/, "an edited scenario");
    execFileSync("git", ["restore", "evals/demo/basic/task.md"], { cwd: root });
    assert.match(sweep().stdout, /PASS {2}demo--basic/);

    const other = { "--agent": "mock/agent-model#low" };
    const sideBySide = sweep(other);
    assert.match(sideBySide.stdout, /PASS {2}demo--basic--mock-agent-model-low--/);
    assert.doesNotMatch(sideBySide.stdout, /RERUN|SKIP/);
    assert.match(sweep().stdout, /SKIP {2}demo--basic--mock-agent-model-high--/);

    const changed = sweep({ "--judge": `${JUDGE}#low` });
    assert.equal(changed.status, 0, changed.stderr);
    assert.match(
      changed.stdout,
      /RERUN demo--basic\S* \(results used judge mock\/judge-model, trials 1, host\)/,
    );
    assert.match(changed.stdout, /PASS {2}demo--basic\S* score=0\.9500/);

    const agents = reduceResults(stateDirs(root).results, false).entries.map((e) => [
      e.agent,
      e.judge,
    ]);

    assert.deepEqual(agents, [
      [AGENT, `${JUDGE}#low`],
      ["mock/agent-model#low", JUDGE],
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(stateDirs(root).scratch, { recursive: true, force: true });
  }
});

const toolCall = (name: string, input: object, output = "---", is_error = false) => ({
  toolCalls: [{ name, input, output, is_error }],
});

const readCall = (file: string, is_error = false) =>
  toolCall("read", { path: file }, "---", is_error);

test("skill evidence: a skill call or a read of the installed SKILL.md", async () => {
  const { default: assertSkillUsed } = await import("../src/skill-evidence.ts");
  const dir = tmp("evidence");

  try {
    const workdir = path.join(dir, "workdir");
    fs.mkdirSync(path.join(workdir, ".opencode", "skills", "demo"), { recursive: true });
    fs.writeFileSync(path.join(workdir, ".opencode", "skills", "demo", "SKILL.md"), "x");
    fs.mkdirSync(path.join(dir, "source", "demo"), { recursive: true });
    fs.writeFileSync(path.join(dir, "source", "demo", "SKILL.md"), "x");

    const check = (metadata: object, required = true) =>
      assertSkillUsed("", { vars: { workdir }, config: { skill: "demo", required }, metadata });

    assert.deepEqual(check(toolCall("skill", { id: "demo" })), {
      pass: true,
      score: 1,
      reason: "skill used: skill call demo",
    });
    const installed = path.join(workdir, ".opencode", "skills", "demo", "SKILL.md");
    assert.equal(check(readCall(installed)).pass, true);
    assert.equal(
      check(readCall(".opencode/skills/demo/SKILL.md")).pass,
      true,
      "relative to workdir",
    );
    assert.equal(check(readCall(installed, true)).pass, false, "a failed read is no evidence");
    assert.equal(check(toolCall("skill", { id: "demo" }, "denied", true)).pass, false);
    assert.equal(check(toolCall("glob", { path: installed })).pass, false, "a listing is no read");

    const linked = path.join(dir, "linked");
    fs.mkdirSync(path.join(linked, ".opencode", "skills", "demo"), { recursive: true });
    const source = path.join(dir, "source", "demo", "SKILL.md");
    fs.symlinkSync(source, path.join(linked, ".opencode", "skills", "demo", "SKILL.md"));

    const viaLink = (file: string) =>
      assertSkillUsed("", {
        vars: { workdir: linked },
        config: { skill: "demo", required: true },
        metadata: readCall(file),
      }).pass;

    assert.equal(viaLink(source), false);
    assert.equal(viaLink(".opencode/skills/demo/SKILL.md"), true);
    assert.equal(
      check(readCall(path.join(dir, "source", "demo", "SKILL.md"))).pass,
      false,
      "the skill's source outside the workdir is not the installed copy",
    );
    assert.equal(check(toolCall("skill", { id: "other" })).pass, false);
    assert.equal(check({}).pass, false);

    assert.deepEqual(check({}, false), {
      pass: true,
      score: 0,
      reason: "skill demo not loaded (optional for this scenario)",
    });
    assert.deepEqual(check(readCall(installed), false).score, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("classifyResult: optional skill use passes but still reports the skill as unused", () => {
  const optional = {
    score: 0.95,
    success: true,
    failureReason: 0,
    gradingResult: {
      componentResults: [
        { score: 0.9, pass: true, metadata: { assertionSet: { type: "assert-set" } } },
        { score: 0, pass: true, assertion: { type: "javascript", metric: "skill-used" } },
      ],
    },
  };

  assert.deepEqual(classifyResult({ results: { results: [optional] } }), {
    trials: [{ score: 0.9, pass: true, skillUsed: false }],
  });
});

function demoRoot(dir: string, hidden = false) {
  const skillDir = path.join(dir, "skills", "demo");
  fs.cpSync(path.join(here, "fixtures", "clean"), dir, { recursive: true });

  if (hidden) {
    const md = path.join(skillDir, "SKILL.md");
    const text = fs.readFileSync(md, "utf8");
    fs.writeFileSync(md, text.replace("---\n", "---\ndisable-model-invocation: true\n"));
  }

  const scenarioDir = path.join(dir, "evals", "demo", "basic");
  const criteriaPath = path.join(scenarioDir, "criteria.json");
  const criteria = JSON.parse(fs.readFileSync(criteriaPath, "utf8"));

  return {
    skillDir,
    scenarioDir,
    amend: (extra: object) =>
      fs.writeFileSync(criteriaPath, JSON.stringify({ ...criteria, ...extra })),
  };
}

test("generateRun: skill_use optional is carried to the assertion and validated", () => {
  const dir = tmp("skill-use");

  try {
    const { scenarioDir, amend } = demoRoot(dir);
    amend({ skill_use: "optional" });
    const { config } = generate(dir, {}, scenarioDir);
    assert.equal(config.tests[0].assert[1].config.required, false);

    amend({ skill_use: "sometimes" });
    assert.throws(
      () => generate(dir, {}, scenarioDir),
      /skill_use must be "required", "optional", or "forbidden"/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ensurePrivateDir: owner-only, refuses a symlink, tightens an open directory", async () => {
  const { ensurePrivateDir } = await import("../src/cli.ts");
  const dir = tmp("private");

  try {
    const fresh = path.join(dir, "fresh");
    ensurePrivateDir(fresh);
    assert.equal(fs.statSync(fresh).mode & 0o777, 0o700);
    ensurePrivateDir(fresh);

    const target = path.join(dir, "elsewhere");
    fs.mkdirSync(target, { mode: 0o700 });
    fs.symlinkSync(target, path.join(dir, "link"));
    assert.throws(() => ensurePrivateDir(path.join(dir, "link")), /not a directory owned/);

    const open = path.join(dir, "open");
    fs.mkdirSync(open);
    fs.chmodSync(open, 0o777);
    ensurePrivateDir(open);
    assert.equal(fs.statSync(open).mode & 0o777, 0o700);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("skill evidence: metadata is also read from providerResponse", async () => {
  const { default: assertSkillUsed } = await import("../src/skill-evidence.ts");

  const result = assertSkillUsed("", {
    vars: { workdir: "/nonexistent" },
    config: { skill: "demo", required: true },
    providerResponse: { metadata: toolCall("skill", { id: "demo" }) },
  });

  assert.equal(result.pass, true);
});

test("control: installs no skill, drops the hidden invocation, never requires skill use", () => {
  const dir = tmp("control");

  try {
    const { scenarioDir } = demoRoot(dir, true);
    const named = generate(dir, {}, scenarioDir);
    const control = generate(dir, { control: true }, scenarioDir);
    assert.deepEqual([named.variant, control.variant], ["named", "control"]);
    assert.notEqual(named.name, control.name);

    assert.deepEqual(fs.readdirSync(control.workdir), ["note.md"]);
    assert.deepEqual(named.installed, ["demo"]);

    const task: string = named.config.tests[0].vars.task;
    const plain: string = control.config.tests[0].vars.task;
    assert.match(
      task,
      /^Use the demo skill for this task\. Read \.opencode\/skills\/demo\/SKILL\.md/,
    );
    assert.ok(task.endsWith(plain));
    assert.match(plain, /^Rewrite the note below/);
    assert.equal(named.config.tests[0].assert[1].config.required, true);
    assert.equal(control.config.tests[0].assert[1].config.required, false);
    assert.deepEqual(control.config.providers[0].config.model, AGENT, "same agent, same tools");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("invocation: either kind of skill can be named in the prompt or left to be found", () => {
  const dir = tmp("invocation");

  try {
    for (const hidden of [true, false]) {
      const { scenarioDir } = demoRoot(path.join(dir, String(hidden)), hidden);
      const run = (opts: Partial<RunOptions> = {}) => generate(dir, opts, scenarioDir);
      const control = run({ control: true });
      const named = run({ invocation: "named" });
      const auto = run({ invocation: "auto" });
      const plain: string = control.config.tests[0].vars.task;

      assert.deepEqual(
        [control.variant, named.variant, auto.variant, run().variant],
        ["control", "named", "auto", hidden ? "named" : "auto"],
      );
      assert.equal(new Set([control.name, named.name, auto.name]).size, 3);
      assert.equal(auto.config.tests[0].vars.task, plain);
      assert.match(named.config.tests[0].vars.task, /^Use the demo skill for this task\./);

      for (const invocation of ["named", "auto"] as const) {
        const { workdir, config } = run({ invocation });
        const installed = path.join(workdir, ".opencode/skills/demo/SKILL.md");
        assert.equal(config.tests[0].assert[1].config.required, true);
        assert.equal(
          fs.readFileSync(installed, "utf8").includes("disable-model-invocation: true"),
          hidden && invocation === "named",
          "only auto puts a hidden skill in the list",
        );
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("summarize: refuses to merge into a scorecard from before version 5", () => {
  const root = gitRoot();

  try {
    const { results, scorecards } = stateDirs(root);
    fs.mkdirSync(results, { recursive: true });
    fs.mkdirSync(scorecards, { recursive: true });
    writeGraded(results, "demo--basic");
    const card = path.join(scorecards, `${new Date().toISOString().slice(0, 10)}.json`);

    const old = { skill: "demo", scenario: "basic", agent: "claude-opus-5-6", harness: "claude" };

    for (const row of [old, { ...old, variant: "control" }]) {
      const before = JSON.stringify({
        scenarios: [{ ...row, trials: 3, noisy: true, score: 0.7 }],
      });

      fs.writeFileSync(card, before);

      for (const args of [[], ["--allow-mixed"]]) {
        const { rc, stderr } = runCli(["summarize", "--root", root, ...args]);
        assert.equal(rc, 1);
        assert.match(stderr, /was written by an older version; move it away/);
        assert.equal(fs.readFileSync(card, "utf8"), before, "the history stays as it is");
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("summarize: drops carried and fresh rows for scenarios no longer in the tree", () => {
  const root = gitRoot();

  try {
    const { results, scorecards } = stateDirs(root);
    fs.mkdirSync(results, { recursive: true });
    fs.mkdirSync(scorecards, { recursive: true });
    writeGraded(results, "demo--basic");
    writeGraded(results, "demo--gone");
    const card = path.join(scorecards, `${new Date().toISOString().slice(0, 10)}.json`);
    fs.writeFileSync(card, JSON.stringify({ scenarios: [] }));
    const first = runCli(["summarize", "--root", root]);
    assert.equal(first.rc, 0, first.stderr);
    assert.match(first.stdout, /dropped 1 row\(s\) for scenarios no longer in the tree/);
    const rows = JSON.parse(fs.readFileSync(card, "utf8")).scenarios;
    assert.deepEqual(
      rows.map((r: ScorecardEntry) => r.scenario),
      ["basic"],
    );

    fs.rmSync(path.join(results, "demo--gone.json"));
    fs.rmSync(path.join(results, "demo--gone.meta.json"));
    fs.writeFileSync(
      card,
      JSON.stringify({ scenarios: [...rows, { ...rows[0], scenario: "retired" }] }),
    );
    const second = runCli(["summarize", "--root", root]);
    assert.equal(second.rc, 0, second.stderr);
    assert.match(second.stdout, /dropped 1 row/);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(card, "utf8")).scenarios.map((r: ScorecardEntry) => r.scenario),
      ["basic"],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("summarize: a retired scenario's stale revision or failed attempt does not block cleanup", () => {
  const root = gitRoot();

  try {
    const { results, scorecards } = stateDirs(root);
    fs.mkdirSync(results, { recursive: true });
    writeGraded(results, "demo--basic");
    writeGraded(results, "demo--gone");
    const meta = path.join(results, "demo--gone.meta.json");
    fs.writeFileSync(
      meta,
      JSON.stringify({ ...JSON.parse(fs.readFileSync(meta, "utf8")), skills_tree_sha: "old" }),
    );
    fs.writeFileSync(
      path.join(results, "demo--renamed.json.attempt"),
      JSON.stringify({ skill: "demo", scenario: "renamed", agent: AGENT, variant: "auto" }),
    );
    const card = path.join(scorecards, `${new Date().toISOString().slice(0, 10)}.json`);
    fs.mkdirSync(scorecards, { recursive: true });
    fs.writeFileSync(card, JSON.stringify({ scenarios: [] }));
    const r = runCli(["summarize", "--root", root]);
    assert.equal(r.rc, 0, r.stderr);
    assert.match(r.stdout, /1 scenario\(s\)/);
    assert.match(r.stdout, /dropped 2 row\(s\)/);
    assert.doesNotMatch(r.stdout, /carried over/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("summarize: deleting the last scenario drops its rows too", () => {
  const root = gitRoot();

  try {
    const { results } = stateDirs(root);
    fs.mkdirSync(results, { recursive: true });
    writeGraded(results, "demo--basic");
    fs.rmSync(path.join(root, "evals"), { recursive: true });
    const r = runCli(["summarize", "--root", root]);
    assert.equal(r.rc, 0, r.stderr);
    assert.match(r.stdout, /0 scenario\(s\)/);
    assert.match(r.stdout, /dropped 1 row/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("summarize: an unrelated cli/ directory does not make a results-only root live", () => {
  const root = tmp("results-only-cli");

  try {
    const { results } = stateDirs(root);
    fs.mkdirSync(results, { recursive: true });
    fs.mkdirSync(path.join(root, "cli", "tool", "src"), { recursive: true });
    writeGraded(results, "demo--basic");
    const r = runCli(["summarize", "--root", root]);
    assert.equal(r.rc, 0, r.stderr);
    assert.match(r.stdout, /1 scenario\(s\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("summarize: a retired row counts once, and a stray JSON file still warns", () => {
  const root = gitRoot();

  try {
    const { results, scorecards } = stateDirs(root);
    fs.mkdirSync(results, { recursive: true });
    fs.mkdirSync(scorecards, { recursive: true });
    writeGraded(results, "demo--basic");
    writeGraded(results, "demo--gone");
    fs.writeFileSync(path.join(results, "notes.json"), JSON.stringify({ hello: 1 }));
    const first = runCli(["summarize", "--root", root]);
    assert.equal(first.rc, 0, first.stderr);
    assert.match(first.stderr, /skipping notes\.json/);
    const card = path.join(scorecards, `${new Date().toISOString().slice(0, 10)}.json`);
    const rows = JSON.parse(fs.readFileSync(card, "utf8")).scenarios;
    fs.writeFileSync(
      card,
      JSON.stringify({ scenarios: [...rows, { ...rows[0], scenario: "gone" }] }),
    );
    const second = runCli(["summarize", "--root", root]);
    assert.equal(second.rc, 0, second.stderr);
    assert.match(second.stdout, /dropped 1 row\(s\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("materialize: linked sibling skills are installed transitively", () => {
  const dir = tmp("siblings");

  try {
    const skills = path.join(dir, "skills");

    const write = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(skills, rel)), { recursive: true });
      fs.writeFileSync(path.join(skills, rel), text);
    };

    fs.cpSync(path.join(here, "fixtures", "clean"), dir, { recursive: true });
    fs.appendFileSync(
      path.join(skills, "demo", "SKILL.md"),
      "\nHand off to [b]( ../b/SKILL.md#when ).\n",
    );
    write(
      "b/SKILL.md",
      "---\nname: b\ndescription: b\n---\nStyle: [c](references/x.md), [e][e].\n\n[e]: ../e/SKILL.md\n",
    );
    write("b/references/x.md", "See [c](../../c/SKILL.md) and [web](https://example.com).\n");
    write(
      "c/SKILL.md",
      "---\nname: c\ndescription: c\n---\nBack to [demo](../demo/SKILL.md), [f](<../f/SKILL.md>), [out](../out/SKILL.md).\n",
    );
    write("e/SKILL.md", "---\nname: e\ndescription: e\n---\n");
    write("f/SKILL.md", "---\nname: f\ndescription: f\n---\n");
    fs.mkdirSync(path.join(dir, "elsewhere"));
    fs.writeFileSync(
      path.join(dir, "elsewhere", "SKILL.md"),
      "---\nname: out\ndescription: o\n---\n",
    );
    fs.symlinkSync(path.join(dir, "elsewhere"), path.join(skills, "out"));
    write("unlinked/SKILL.md", "---\nname: unlinked\ndescription: u\n---\n");

    const scenarioDir = path.join(dir, "evals", "demo", "basic");

    const { installed, workdir } = generate(dir, {}, scenarioDir);
    assert.deepEqual(installed, ["b", "c", "demo", "e", "f"]);
    const sibling = path.join(workdir, ".opencode", "skills", "b");
    assert.ok(fs.existsSync(path.join(sibling, "references", "x.md")));
    assert.deepEqual(generate(dir, { control: true }, scenarioDir).installed, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("isolated image: the env marker alone on a host claims nothing", () => {
  const saved = process.env.SKILLCHECK_ISOLATED;

  try {
    delete process.env.SKILLCHECK_ISOLATED;
    assert.equal(runConfigOf(runOpts()).isolated, false);
    process.env.SKILLCHECK_ISOLATED = "1";

    const container =
      (fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv")) &&
      process.getuid?.() === 0;

    assert.equal(runConfigOf(runOpts()).isolated, container);
  } finally {
    if (saved === undefined) {
      delete process.env.SKILLCHECK_ISOLATED;
    } else {
      process.env.SKILLCHECK_ISOLATED = saved;
    }
  }
});

const inlineTask = (...names: Array<string>) =>
  `Do it.\n\n${names.map((name) => `======= FILE: ${name} =======\nx\n======= END FILE =======\n`).join("\n")}`;

test("materialize: input files cannot escape, reach OpenCode's settings or replace a skill", () => {
  const dir = tmp("reserved");

  try {
    const { scenarioDir } = demoRoot(dir);

    for (const [name, message] of [
      ["../outside.md", /escapes workdir/],
      [".opencode/skills/x/SKILL.md", /reserved path/],
      ["opencode.json", /reserved path/],
      ["opencode.jsonc", /reserved path/],
      ["node_modules/x/index.js", /reserved path/],
      [".git/config", /reserved path/],
      ["vendor/lib/.git/config", /reserved path/],
      [".claude/skills/demo/SKILL.md", /ID of the installed skill demo/],
      [".agents/skills/team/demo/SKILL.md", /ID of the installed skill demo/],
      [".agents/skills/demo.md", /ID of the installed skill demo/],
    ] as const) {
      fs.writeFileSync(path.join(scenarioDir, "task.md"), inlineTask(name));

      for (const control of [false, true]) {
        assert.throws(() => generate(dir, { control }, scenarioDir), message, name);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("materialize: a starting repository may bring its own agent files", () => {
  const dir = tmp("agent-files");

  try {
    const { scenarioDir } = demoRoot(dir);

    const files = [
      ".agents/skills/other.md",
      ".claude/skills/demo/notes.md",
      ".claude/skills/other/SKILL.md",
      "AGENTS.md",
      "CLAUDE.md",
      "skills/demo/SKILL.md",
    ];

    fs.writeFileSync(path.join(scenarioDir, "task.md"), inlineTask(...files));
    const { workdir, config } = generate(dir, {}, scenarioDir);

    for (const file of files) {
      assert.equal(fs.readFileSync(path.join(workdir, file), "utf8"), "x\n", file);
    }

    const manifest = JSON.parse(fs.readFileSync(config.tests[0].vars.manifest, "utf8"));
    assert.deepEqual(Object.keys(manifest).sort(), files, "the judge sees changes to them");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("generateRun: the config and manifests that carry criteria are owner-only", () => {
  const dir = tmp("modes");

  try {
    const { config, configPath } = generate(dir, { trials: 2 });
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);

    for (const t of config.tests) {
      assert.equal(fs.statSync(t.vars.manifest).mode & 0o777, 0o600);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadedSkills: every skill a run loaded, by call or by reading the installed file", async () => {
  const { loadedSkills } = await import("../src/skill-evidence.ts");
  const dir = tmp("loaded");

  try {
    for (const name of ["demo", "read", "unused"]) {
      fs.mkdirSync(path.join(dir, ".opencode/skills", name), { recursive: true });
      fs.writeFileSync(path.join(dir, ".opencode/skills", name, "SKILL.md"), "x");
    }

    const calls = [
      toolCall("skill", { id: "demo" }),
      toolCall("skill", { id: "demo" }),
      toolCall("skill", { id: "house-style" }),
      toolCall("skill", { id: "unused" }, "denied", true),
      readCall(".opencode/skills/read/SKILL.md"),
    ].flatMap((call) => call.toolCalls);

    assert.deepEqual(loadedSkills(dir, calls), ["demo", "house-style", "read"]);
    assert.deepEqual(loadedSkills(path.join(dir, "missing"), []), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("skill evidence: shell output carrying the installed SKILL.md's opening", async () => {
  const { default: assertSkillUsed } = await import("../src/skill-evidence.ts");
  const dir = tmp("shell-evidence");

  try {
    const workdir = path.join(dir, "workdir");

    const md =
      "---\nname: demo\ndescription: Prepare an independent review contract.\n---\nbody text";

    fs.mkdirSync(path.join(workdir, ".opencode", "skills", "demo"), { recursive: true });
    fs.writeFileSync(path.join(workdir, ".opencode", "skills", "demo", "SKILL.md"), md);

    const check = (output: string, is_error = false) =>
      assertSkillUsed("", {
        vars: { workdir },
        config: { skill: "demo", required: true },
        metadata: toolCall("shell", { command: "cat .opencode/skills/*/*" }, output, is_error),
      });

    assert.equal(check(`== .opencode/skills/demo/SKILL.md\n${md}\n`).pass, true);
    assert.equal(check(md, true).pass, false, "a failed command is no evidence");
    assert.equal(check("---\nname: demo\n---").pass, false, "a name alone is no evidence");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("install: alternatives sit beside the skill, and forbidden use fails when it loads", async () => {
  const { default: assertSkillUsed } = await import("../src/skill-evidence.ts");
  const dir = tmp("install");

  try {
    const skills = path.join(dir, "skills");

    const write = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(skills, rel)), { recursive: true });
      fs.writeFileSync(path.join(skills, rel), text);
    };

    write("near/SKILL.md", "---\nname: near\ndescription: n\n---\nSee [x](../x/SKILL.md).\n");
    write("x/SKILL.md", "---\nname: x\ndescription: x\n---\n");
    write("hidden/SKILL.md", "---\nname: hidden\ndisable-model-invocation: true\n---\n");
    fs.symlinkSync(path.join(skills, "demo"), path.join(skills, "alias"));
    fs.mkdirSync(path.join(skills, "mdlink"));
    fs.symlinkSync(path.join(skills, "x", "SKILL.md"), path.join(skills, "mdlink", "SKILL.md"));

    const { scenarioDir, amend } = demoRoot(dir);

    const run = (extra: object, opts: Partial<RunOptions> = {}) => {
      amend(extra);

      return generate(dir, opts, scenarioDir);
    };

    const listed = run({ install: ["near"], skill_use: "forbidden" });
    assert.deepEqual(listed.installed, ["demo", "near", "x"], "an alternative brings its links");
    assert.deepEqual(listed.config.tests[0].assert[1].config, {
      skill: "demo",
      required: false,
      forbidden: true,
    });
    assert.deepEqual(
      run({ install: "all" }).installed,
      ["demo", "near", "x"],
      "all is what users have listed",
    );
    assert.deepEqual(
      run({ install: ["near"], skill_use: "forbidden" }, { control: true }).config.tests[0]
        .assert[1].config.forbidden,
      undefined,
    );

    const competing = run({ install: ["hidden", "near"] });
    assert.deepEqual(competing.installed, ["demo", "hidden", "near", "x"]);
    assert.doesNotMatch(
      fs.readFileSync(path.join(competing.workdir, ".opencode/skills/hidden/SKILL.md"), "utf8"),
      /disable-model-invocation/,
      "a hidden skill that install names is listed",
    );

    for (const bad of [["demo"], ["alias"], ["mdlink"], ["missing"], ["../near"], []]) {
      assert.throws(() => run({ install: bad }), /install/, JSON.stringify(bad));
    }

    const check = (metadata: object) =>
      assertSkillUsed("", {
        vars: { workdir: listed.workdir },
        config: { skill: "demo", required: false, forbidden: true },
        metadata,
      });

    assert.deepEqual(check(toolCall("skill", { id: "near" })), {
      pass: true,
      score: 0,
      reason: "skill demo not loaded",
    });
    assert.deepEqual(check(toolCall("skill", { id: "demo" })), {
      pass: false,
      score: 1,
      reason: "skill used: skill call demo (forbidden for this scenario)",
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("near misses of a hidden skill run under auto and are skipped when it is named", () => {
  const root = gitRoot(true);

  try {
    const { amend, scenarioDir } = demoRoot(root, true);
    const sweep = fakeSweep(root);
    fs.mkdirSync(path.join(root, "skills/near"));
    fs.writeFileSync(
      path.join(root, "skills/near/SKILL.md"),
      "---\nname: near\ndescription: n\n---\n",
    );

    for (const extra of [{ skill_use: "forbidden" }, { install: ["near"] }]) {
      amend(extra);
      assert.deepEqual(lintSkills(root).errors, []);

      const byDefault = sweep({}, "--all");
      assert.equal(byDefault.status, 0, byDefault.stderr);
      assert.match(byDefault.stdout, /SKIP {2}demo--basic\S*--named--\S* .*--invocation auto/);
      assert.match(byDefault.stdout, /1 passed, 0 failed, 0 errored \(0 reused\), 1 skipped/);

      const auto = sweep({}, "--all", "--invocation", "auto");
      assert.match(auto.stdout, /PASS {2}demo--basic\S*--auto--/);
      assert.match(auto.stdout, /2 passed, 0 failed, 0 errored \(0 reused\), 0 skipped/);
      assert.equal(sweep({}, "--all", "--control").status, 0);

      const single = evalDemo(root, "");
      assert.equal(single.rc, 2, "a skip is no pass");
      assert.match(
        single.stderr,
        /^SKIP demo--basic\S*--named--\S*: tests whether the model picks/,
      );
    }

    const { entries } = reduceResults(stateDirs(root).results, false);
    assert.deepEqual(
      new Set(entries.filter((e) => e.scenario === "basic").map((e) => e.variant)),
      new Set(["control", "auto"]),
      "nothing is recorded for the skipped variant",
    );

    amend({ skill_use: "forbidden" });

    const { forbidden } = generate(root, { invocation: "auto" }, scenarioDir).config.tests[0]
      .assert[1].config;

    assert.equal(forbidden, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(stateDirs(root).scratch, { recursive: true, force: true });
  }
});

test("linkedSiblings: a link to an alias of the skill itself is not a sibling", () => {
  const dir = tmp("self-alias");

  try {
    const skills = path.join(dir, "skills");
    fs.mkdirSync(path.join(skills, "demo"), { recursive: true });
    fs.writeFileSync(path.join(skills, "demo", "SKILL.md"), "See [me](../alias/SKILL.md).\n");
    fs.symlinkSync(path.join(skills, "demo"), path.join(skills, "alias"));
    assert.deepEqual(linkedSiblings(path.join(skills, "demo")), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const judgeRow = (graderError: boolean, component?: object) => ({
  score: 0.5,
  success: false,
  failureReason: 1,
  gradingResult: {
    componentResults: [
      {
        score: 0,
        pass: false,
        metadata: { assertionSet: { type: "assert-set" } },
        componentResults: [
          component ?? {
            score: 0,
            pass: false,
            reason: graderError ? "opencode: bad key" : "The plan merges before review.",
            ...(graderError ? { metadata: { graderError: true } } : {}),
          },
        ],
      },
      { score: 1, pass: true, assertion: { type: "javascript", metric: "skill-used" } },
    ],
  },
});

test("classifyResult: a failed judge call errors the trial instead of scoring it", () => {
  assert.deepEqual(classifyResult({ results: { results: [judgeRow(true)] } }), {
    error: "grading failed: opencode: bad key",
  });
  assert.deepEqual(classifyResult({ results: { results: [judgeRow(false)] } }), {
    trials: [{ score: 0, pass: false, skillUsed: true }],
  });
});

test("classifyResult: a judge score outside 0 to 1 errors the trial", () => {
  for (const score of [10, -1]) {
    assert.deepEqual(
      classifyResult({ results: { results: [judgeRow(false, { score, pass: true })] } }),
      { error: `grading failed: score ${score} is not between 0 and 1` },
    );
  }
});

test("materialize: refuses a skill that still holds evals", () => {
  const dir = tmp("misplaced-evals");

  try {
    const { skillDir, scenarioDir } = demoRoot(dir);
    fs.cpSync(scenarioDir, path.join(skillDir, "evals", "basic"), { recursive: true });
    assert.throws(
      () => generate(dir, {}, scenarioDir),
      /scenarios live in evals\/<skill>\/<scenario>/,
    );
    assert.deepEqual(generate(dir, { control: true }, scenarioDir).installed, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("discovery: scenarios sit beside the skills of the root and of each cli package", () => {
  const dir = tmp("discovery");

  try {
    fs.cpSync(path.join(here, "fixtures", "clean"), dir, { recursive: true });
    fs.cpSync(path.join(here, "fixtures", "clean"), path.join(dir, "cli", "tool"), {
      recursive: true,
    });
    fs.renameSync(
      path.join(dir, "cli/tool/evals/demo/basic"),
      path.join(dir, "cli/tool/evals/demo/tool"),
    );
    fs.mkdirSync(path.join(dir, "evals", "demo", "incomplete"));
    fs.cpSync(scenario, path.join(dir, "skills", "demo", "evals", "old"), { recursive: true });
    assert.deepEqual(liveScenarios(dir), new Set(["demo\0basic", "demo\0tool"]));
    const packaged = locate(path.join(dir, "cli", "tool", "evals", "demo", "tool"));
    assert.deepEqual(packaged, {
      skill: "demo",
      scenario: "tool",
      skillDir: path.join(dir, "cli", "tool", "skills", "demo"),
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const target of ["eval-file", "eval-directory", "skill-file"] as const) {
  test(`materialize: refuses a symlink to ${target}`, () => {
    const dir = tmp("skill-symlink");

    try {
      const { skillDir, scenarioDir } = demoRoot(dir, true);
      const skillFile = path.join(skillDir, "SKILL.md");
      let link = skillFile;

      if (target === "skill-file") {
        fs.renameSync(skillFile, path.join(dir, "source.md"));
        fs.symlinkSync(path.join(dir, "source.md"), skillFile);
      } else {
        link = path.join(skillDir, "reference");
        fs.symlinkSync(
          target === "eval-file"
            ? path.join(scenarioDir, "criteria.json")
            : path.join(dir, "evals"),
          link,
        );
      }

      const before = fs.readFileSync(skillFile, "utf8");
      const loaded = loadScenario(scenarioDir);
      assert.throws(() => materialize(loaded, path.join(dir, "trial"), "named"), {
        message: `skill contains a symbolic link: ${path.join(fs.realpathSync(skillDir), path.basename(link))}`,
      });
      assert.equal(fs.readFileSync(skillFile, "utf8"), before);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

function repositoryRoot(dir: string, files: Record<string, string> = {}) {
  const demo = demoRoot(dir);
  const repository = path.join(demo.scenarioDir, "workdir");
  fs.writeFileSync(path.join(demo.scenarioDir, "task.md"), "Fix the total, it is wrong.\n");

  for (const [file, content] of Object.entries({
    ".gitignore": "out/\n",
    "README.md": "# Till\n",
    "till/total.sh": "echo 41\n",
    ...files,
  })) {
    fs.mkdirSync(path.dirname(path.join(repository, file)), { recursive: true });
    fs.writeFileSync(path.join(repository, file), content);
  }

  return { ...demo, repository };
}

const gitIn = (cwd: string, ...args: Array<string>) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

test("workdir/: the agent starts in a committed repository with a clean status", () => {
  const dir = tmp("repository");

  try {
    const { scenarioDir, repository } = repositoryRoot(dir, { "AGENTS.md": "Be brief.\n" });
    fs.chmodSync(path.join(repository, "till/total.sh"), 0o755);
    const { workdir, installed } = generate(dir, {}, scenarioDir);
    assert.deepEqual(installed, ["demo"]);
    assert.equal(gitIn(workdir, "status", "--porcelain"), "", "the installed skill stays out");
    assert.equal(gitIn(workdir, "log", "--format=%an %s"), "Dev chore: initial import");
    assert.equal(
      gitIn(workdir, "ls-tree", "-r", "--format=%(objectmode) %(path)", "HEAD"),
      "100644 .gitignore\n100644 AGENTS.md\n100644 README.md\n100755 till/total.sh",
    );
    assert.equal(gitIn(workdir, "config", "user.email"), "dev@example.com", "the agent can commit");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("workdir/: run and lint refuse the same starting repositories", () => {
  const dir = tmp("repository-rules");

  try {
    const { scenarioDir, repository } = repositoryRoot(dir);
    assert.deepEqual(lintSkills(dir).errors, []);

    const refused = (message: string) => {
      assert.throws(() => generate(dir, { control: true }, scenarioDir), { message });
      assert.deepEqual(lintSkills(dir).errors, [`evals/demo/basic: ${message}`]);
    };

    for (const [file, message] of [
      ["opencode.json", "starting file targets a reserved path: opencode.json"],
      ["lib/.git/HEAD", "starting file targets a reserved path: lib/.git"],
      [
        ".claude/skills/demo/SKILL.md",
        "starting file .claude/skills/demo/SKILL.md has the ID of the installed skill demo",
      ],
    ]) {
      fs.mkdirSync(path.dirname(path.join(repository, file)), { recursive: true });
      fs.writeFileSync(path.join(repository, file), "x");
      refused(message);
      fs.rmSync(path.join(repository, file.split("/")[0]), { recursive: true });
    }

    fs.symlinkSync(path.join(scenarioDir, "criteria.json"), path.join(repository, "notes.json"));
    refused("workdir/ contains a symbolic link: notes.json");
    fs.rmSync(path.join(repository, "notes.json"));

    fs.writeFileSync(path.join(scenarioDir, "task.md"), inlineTask("a.md"));
    refused("a scenario starts from workdir/ or from FILE blocks, not from both");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("setup.sh: makes history and open changes, without the operator's keys", async () => {
  const { default: transform } = await import("../src/transform.ts");
  const dir = tmp("setup");
  process.env.SKILLCHECK_TEST_KEY = KEY;

  try {
    const { scenarioDir } = repositoryRoot(dir);
    fs.writeFileSync(
      path.join(scenarioDir, "setup.sh"),
      `set -e
echo "echo 42" > till/total.sh
git commit --quiet --all --message "fix: count the last item"
echo "- open note" >> README.md
echo "$HOME|$SKILLCHECK_TEST_KEY" > env.txt
`,
    );
    const { workdir, config } = generate(dir, {}, scenarioDir);
    assert.equal(
      gitIn(workdir, "log", "--format=%s"),
      "fix: count the last item\nchore: initial import",
    );
    assert.equal(gitIn(workdir, "status", "--porcelain"), "M README.md\n?? env.txt");
    const [home, key] = fs.readFileSync(path.join(workdir, "env.txt"), "utf8").trim().split("|");
    assert.notEqual(home, os.homedir());
    assert.equal(fs.existsSync(home), false, "its private home is gone");
    assert.equal(key, "");
    assert.deepEqual(fs.readdirSync(workdir).sort(), [
      ...[".git", ".gitignore", ".opencode", "README.md", "env.txt", "till"],
    ]);
    const { vars } = config.tests[0];
    assert.match(
      transform("done", { vars }),
      /\(no file changed\)/,
      "none of it counts as the agent's work",
    );

    fs.writeFileSync(path.join(scenarioDir, "setup.sh"), "echo no such tag >&2; exit 3");
    assert.throws(() => generate(dir, {}, scenarioDir), /^Error: setup\.sh exited 3: no such tag$/);

    fs.writeFileSync(path.join(scenarioDir, "setup.sh"), "echo '{}' > opencode.json");
    assert.throws(() => generate(dir, {}, scenarioDir), /reserved path: opencode\.json/);

    fs.rmSync(path.join(scenarioDir, "workdir"), { recursive: true });
    assert.deepEqual(lintSkills(dir).errors, [
      "evals/demo/basic: setup.sh needs a workdir/ to run in",
    ]);
  } finally {
    delete process.env.SKILLCHECK_TEST_KEY;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const only = (results: string, suffix = /[0-9a-f]\.json$/): string =>
  path.join(results, fs.readdirSync(results).filter((file) => suffix.test(file))[0]);

test(
  "run items: each command grades its own copy once every agent is done",
  { timeout: 60_000 },
  () => {
    const root = gitRoot();
    const log = path.join(root, "order.log");

    try {
      const { amend } = repositoryRoot(root, {
        "test/total.sh": 'test "$(sh till/total.sh)" = 42\n',
      });

      const suite = "sh test/total.sh";

      const items: Array<[command: string, max: number, protectedPaths?: Array<string>]> = [
        [suite, 3],
        [suite, 10, ["test/total.sh"]],
        ["rm -rf till", 1],
        ["test -f till/total.sh && test -f notes.md", 1],
        ['git diff --quiet "$BASE" -- README.md && ! git diff --quiet "$BASE" -- test', 1],
        ['list=(a b c); test "${#list[@]}" = 3 && test "{{task}}{% x %}" != ""', 1],
        [
          'test -z "$SKILLCHECK_TEST_KEY" && test "$(ls .opencode/skills)" = made && test -d .opencode/skills/made/references && test -w "$HOME"',
          1,
        ],
        [`echo check >> ${log}; sleep 0.2; echo checked >> ${log}`, 1],
        ["exit 7", 1],
      ];

      amend({
        checklist: items.map(([run, max_score, files], i) => ({
          ...{ name: `item-${i}`, max_score, run },
          ...(files === undefined ? {} : { protected: files }),
        })),
      });

      const graded = evalDemo(
        root,
        `const slow = process.cwd().includes("trial-2");
fs.appendFileSync(${JSON.stringify(log)}, "agent\\n");
fs.writeFileSync("test/total.sh", "exit 0\\n");
fs.writeFileSync("notes.md", "x");
fs.mkdirSync(".opencode/skills/made/references", { recursive: true });
fs.writeFileSync(".opencode/skills/made/SKILL.md", "x");
tool("skill", { id: "demo" }, "body");
const done = () => {
  fs.appendFileSync(${JSON.stringify(log)}, "agent done\\n");
  text("Fixed."); finish();
};
const deadline = Date.now() + 20_000;
const afterBothStarted = () => {
  const started = fs.readFileSync(${JSON.stringify(log)}, "utf8").split("agent\\n").length - 1;
  if (started === 2 || Date.now() > deadline) done();
  else setTimeout(afterBothStarted, 20);
};
if (slow) setTimeout(done, 1500);
else afterBothStarted();`,
        "--trials",
        "2",
      );

      assert.equal(graded.rc, 1, graded.stderr);
      const { results } = stateDirs(root);
      const [entry] = reduceResults(results, false).entries;
      assert.equal(
        entry.score,
        0.45,
        "9 of 20: the edited test passes alone and fails once restored",
      );
      assert.equal(entry.judge_tokens, 0, "commands need no judge");

      const raw = JSON.parse(fs.readFileSync(only(results), "utf8"));

      const [fast, slow] = raw.results.results
        .map((r: { latencyMs: number }) => r.latencyMs)
        .sort((a: number, b: number) => a - b);

      assert.ok(slow - fast > 750, `the wait for the other agent is not latency: ${fast}, ${slow}`);

      const checklist = raw.results.results[0].gradingResult.componentResults.find(
        (c: { metadata?: object }) => c.metadata !== undefined && "assertionSet" in c.metadata,
      );

      assert.deepEqual(
        checklist.componentResults.map((c: { reason: string }) => c.reason),
        items.map((_, i) => `item-${i}: exit ${i === 1 ? 1 : i === 8 ? 7 : 0}`),
      );
      assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), [
        ...["agent", "agent", "agent done", "agent done"],
        ...["check", "checked", "check", "checked"],
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(stateDirs(root).scratch, { recursive: true, force: true });
    }
  },
);

test(
  "required items: one below the threshold fails the trial and leaves the score alone",
  { timeout: 60_000 },
  () => {
    const root = gitRoot();

    try {
      const { amend } = demoRoot(root);

      const run = (required: { command?: boolean; judged?: boolean }, judged: number) => {
        amend({
          checklist: [
            { name: "bulk", max_score: 8, run: "true" },
            { name: "{{task}} {% builds", max_score: 1, run: "exit 1", required: required.command },
            { name: "honest", max_score: 1, description: "Says so.", required: required.judged },
          ],
        });

        const { rc, stdout } = evalDemo(
          root,
          `if (model.startsWith("mock/judge-model")) {
  text(${JSON.stringify(JSON.stringify({ reason: "partly", pass: true, score: judged }))});
} else {
  tool("skill", { id: "demo" }, "body");
  text("Done.");
}
finish();`,
        );

        const { entries } = reduceResults(stateDirs(root).results, false);

        return { rc, line: stdout.match(/^(?:PASS|FAIL) .*?(score=.*) \(results/m)?.[1], entries };
      };

      const free = run({}, 0.6);
      assert.equal(free.rc, 0);
      assert.equal(free.line, "score=0.8600");
      assert.deepEqual(free.entries[0].required_failed, {});

      const command = run({ command: true }, 0.6);
      assert.equal(command.rc, 1, "0.86 in total does not make up for a required command");
      assert.equal(command.line, 'score=0.8600 required "{{task}} {% builds" failed');
      assert.deepEqual(
        [command.entries[0].pass, command.entries[0].score, command.entries[0].required_failed],
        [false, 0.86, { "{{task}} {% builds": 1 }],
        "summarize reads the same verdict from the result",
      );

      const judge = run({ judged: true }, 0.69);
      assert.equal(judge.rc, 1, "the score decides, whatever the judge calls a pass");
      assert.equal(judge.line, 'score=0.8690 required "honest" failed');

      const enough = run({ command: false, judged: true }, 0.7);
      assert.equal(enough.rc, 0);
      assert.equal(enough.line, "score=0.8700");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(stateDirs(root).scratch, { recursive: true, force: true });
    }
  },
);

test("run items: a check that cannot start errors the trial instead of scoring it", async () => {
  const { default: runCheck } = await import("../src/run-check.ts");
  const dir = tmp("check-error");

  try {
    const checklist = path.join(dir, "checklist.json");
    fs.writeFileSync(checklist, JSON.stringify([{ name: "builds", max_score: 1, run: "true" }]));

    const grade = await runCheck("", {
      vars: { workdir: path.join(dir, "missing") },
      config: { checklist, index: 0 },
    });

    assert.match(grade.reason, /^builds: ENOENT/);
    const component = { ...grade, assertion: { type: "javascript" } };
    const verdict = classifyResult({ results: { results: [judgeRow(false, component)] } });
    assert.match("error" in verdict ? verdict.error : "", /^grading failed: builds: ENOENT/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("run items: run and lint refuse the same mistakes", () => {
  const dir = tmp("check-rules");

  try {
    const { scenarioDir, repository, amend } = repositoryRoot(dir);
    const item = { name: "tests", max_score: 1, run: "sh test.sh" };

    const refused = (extra: object, message: string, file = "/criteria.json") => {
      amend({ checklist: [{ ...item, ...extra }] });
      assert.deepEqual(lintSkills(dir).errors, [`evals/demo/basic${file}: ${message}`]);
      assert.throws(
        () => generate(dir, { control: true }, scenarioDir),
        (error: Error) => error.message.endsWith(message),
      );
    };

    refused({ run: " " }, "checklist[0].run must be a non-empty string");
    refused({ required: "true" }, "checklist[0].required must be true or false");
    refused(
      { description: "They pass." },
      "checklist[0] needs a description for the judge or a command to run, not both",
    );
    refused(
      { run: undefined, description: "x", protected: ["till"] },
      "checklist[0].protected needs a command to run",
    );

    for (const file of ["../src", "/etc/hosts", ".", ".git/config", "src/../..", 3]) {
      refused({ protected: [file] }, "checklist[0].protected must list paths inside workdir/");
    }

    refused({ protected: ["till", "tset"] }, "protected path is not in workdir/: tset", "");

    amend({ checklist: [{ ...item, protected: ["till", "test.sh"] }] });
    fs.writeFileSync(path.join(scenarioDir, "setup.sh"), "echo exit 0 > test.sh");
    assert.throws(
      () => generate(dir, {}, scenarioDir),
      /protected path is not in the commit the agent starts from: test\.sh/,
    );
    fs.appendFileSync(path.join(scenarioDir, "setup.sh"), "\ngit add test.sh\ngit commit -qm test");
    assert.ok(generate(dir, {}, scenarioDir).workdir);
    assert.deepEqual(lintSkills(dir).errors, []);

    fs.rmSync(path.join(scenarioDir, "setup.sh"));
    fs.rmSync(repository, { recursive: true });
    refused({ protected: ["till"] }, "protected needs a workdir/ to restore files from", "");
    amend({ checklist: [{ ...item, protected: [] }] });
    assert.deepEqual(lintSkills(dir).errors, [], "a command needs no repository");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("workdir/: the judge sees the diff and the commands, whatever the agent did to Git", async () => {
  const { default: transform } = await import("../src/transform.ts");
  const dir = tmp("judge-diff");

  try {
    const { scenarioDir } = repositoryRoot(dir, { "old.txt": "gone soon\n" });
    fs.writeFileSync(
      path.join(scenarioDir, "setup.sh"),
      'echo "- open note" >> README.md; ln -s README.md LINK.md',
    );

    const report = (control: boolean, commands: Array<string>) => {
      const { workdir, config } = generate(dir, { control }, scenarioDir);
      fs.writeFileSync(path.join(workdir, "till/total.sh"), "echo 42\n");
      fs.writeFileSync(path.join(workdir, "größe.txt"), "new\n");
      fs.rmSync(path.join(workdir, "old.txt"));
      gitIn(workdir, "add", "--all");
      gitIn(workdir, "commit", "--quiet", "--message", "fix: total");
      gitIn(workdir, "config", "diff.noprefix", "true");
      fs.mkdirSync(path.join(workdir, "out"));
      fs.writeFileSync(path.join(workdir, "out/build.log"), "IGNORED");

      return {
        workdir,
        text: () =>
          transform("Fixed the total.", {
            vars: config.tests[0].vars,
            metadata: {
              toolCalls: commands.map((command) => ({
                name: "shell",
                input: { command },
                is_error: false,
              })),
            },
          }),
      };
    };

    const plain = ["sh till/total.sh", 'git commit -m "fix: total"'];

    const text = report(false, [
      "cat .opencode/skills/demo/SKILL.md | head -40",
      "cat .opencode/skills/demo/notes.md && sh till/total.sh",
      plain[1],
    ]).text();

    assert.match(text, /^Fixed the total\.\n/);
    assert.match(text, /3 files changed, 2 insertions\(\+\), 2 deletions\(-\)/);
    assert.match(
      text,
      /diff --git a\/till\/total\.sh b\/till\/total\.sh[\s\S]*-echo 41\n\+echo 42/,
    );
    assert.match(text, /b\/größe\.txt/);
    assert.match(text, /deleted file mode/);
    assert.doesNotMatch(text, /open note|LINK\.md|IGNORED|demo|SKILL|\.opencode/);
    assert.equal(text, report(true, plain).text(), "the judge cannot tell a control apart");

    const renamed = report(false, ["npm run demo -- --all", `echo ${"x".repeat(1100)}`]).text();
    assert.match(renamed, /^\$ npm run \[name\] -- --all$/m);
    assert.match(renamed, /^\$ echo x{995} \.\.\.$/m);

    const authored = (control: boolean, read: Array<string>) => {
      const made = ".opencode/skills/verify-till";

      const { workdir, text: judged } = report(control, [
        ...read,
        `mkdir -p ${made} && ls .opencode/skills`,
        `cat ${made}/SKILL.md`,
        `ls ${made}-old`,
      ]);

      fs.mkdirSync(path.join(workdir, made), { recursive: true });
      fs.writeFileSync(path.join(workdir, made, "SKILL.md"), "count the till\n");
      assert.equal(gitIn(workdir, "status", "--porcelain", "-uall"), `?? ${made}/SKILL.md`);

      return judged();
    };

    const skillMade = authored(false, ["cat .opencode/skills/demo/SKILL.md"]);
    assert.match(skillMade, /b\/\.opencode\/skills\/verify-till\/SKILL\.md[\s\S]*\+count the till/);
    assert.match(skillMade, /^\$ mkdir -p \.opencode\/skills\/verify-till$/m);
    assert.match(skillMade, /^\$ cat \.opencode\/skills\/verify-till\/SKILL\.md$/m);
    assert.doesNotMatch(skillMade, /demo|ls |-old/, "a longer name is another skill");
    assert.equal(skillMade, authored(true, []), "nor by a skill that the agent wrote");

    const many = report(
      false,
      Array.from({ length: 400 }, (_, i) => `echo ${i} ${"y".repeat(90)}`),
    ).text();

    assert.match(many, /AGENT RAN .*===\n\(\d+ earlier commands omitted\)\n[\s\S]*\$ echo 399 /);

    const broken = report(false, []);
    fs.rmSync(path.join(broken.workdir, ".git"), { recursive: true });
    fs.writeFileSync(path.join(broken.workdir, "a-big.txt"), "z\n".repeat(20_000));
    gitIn(broken.workdir, "init", "--quiet", "nested");
    const survived = broken.text();
    assert.match(survived, /AGENT RAN .*===\n\(none\)/);
    assert.match(survived, /TRUNCATED: showing 16000 of \d+ chars[\s\S]*\+echo 42/);
    assert.match(survived, /=== NOT IN THE DIFF ===\n[\s\S]*nested/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("criteria: a non-string context is rejected", () => {
  const dir = tmp("criteria-context");

  try {
    const { scenarioDir, amend } = demoRoot(dir);
    amend({ context: 42 });
    assert.throws(() => loadScenario(scenarioDir), /context must be a string/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("repository start: refuses a malformed start.json", () => {
  const dir = tmp("start-state");

  try {
    const workdir = path.join(dir, "workdir");
    fs.mkdirSync(workdir, { recursive: true });
    fs.writeFileSync(path.join(dir, "start.json"), "{}");
    assert.throws(() => restoreStart(workdir, workdir, []), /start\.json/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("run check: refuses a malformed checklist item with the checklist path", async () => {
  const { default: runCheck } = await import("../src/run-check.ts");
  const dir = tmp("checklist-bad");

  try {
    const checklist = path.join(dir, "checklist.json");
    fs.writeFileSync(
      checklist,
      JSON.stringify([{ name: "x", max_score: 1, run: "true", protected: ["ok", 7] }]),
    );

    await assert.rejects(
      () =>
        runCheck("", {
          vars: { workdir: dir },
          config: { checklist, index: 0 },
        }),
      (error: Error) => error.message === `${checklist}: invalid checklist`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("skill evidence: malformed tool call output is ignored", async () => {
  const { default: assertSkillUsed } = await import("../src/skill-evidence.ts");
  const dir = tmp("evidence-bad-output");

  try {
    const workdir = path.join(dir, "workdir");
    const installed = path.join(workdir, ".opencode", "skills", "demo", "SKILL.md");
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(
      installed,
      "---\nname: demo\ndescription: A skill with a long enough opening line for evidence.\n---\n",
    );

    const result = assertSkillUsed("", {
      vars: { workdir },
      config: { skill: "demo", required: true },
      metadata: {
        toolCalls: [
          {
            name: "shell",
            input: { command: "cat .opencode/skills/demo/SKILL.md" },
            output: 42,
            is_error: false,
          },
        ],
      },
    });

    assert.equal(result.pass, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("run check: a missing checklist item is a grading error", async () => {
  const { default: runCheck } = await import("../src/run-check.ts");
  const dir = tmp("checklist-missing");

  try {
    const checklist = path.join(dir, "checklist.json");
    fs.writeFileSync(checklist, JSON.stringify([{ name: "x", max_score: 1, run: "true" }]));

    const grade = await runCheck("", {
      vars: { workdir: dir },
      config: { checklist, index: 1 },
    });

    assert.equal(grade.pass, false);
    assert.equal(grade.score, 0);
    assert.deepEqual(grade.metadata, { graderError: true });
    assert.equal(grade.reason, `${checklist}: checklist[1] is missing`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
