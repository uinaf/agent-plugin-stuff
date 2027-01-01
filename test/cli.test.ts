import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vite-plus/test";
import {
  classifyResult,
  mergeScorecard,
  parseArgs,
  parsePositiveInt,
  reduceResults,
  resolveRoot,
  runOptions,
  stateDirs,
  supportsEvalCommand,
  toolVersion,
  treeShaOf,
} from "../src/cli.ts";
import type { ScorecardEntry, Verdict } from "../src/cli.ts";
import { generateRun, resolvePackageDir, runNameFor } from "../src/scenario.ts";
import { AGENT, fakeOpencode, JUDGE, KEY, providerConfig } from "./opencode.ts";

const here = import.meta.dirname;
const cli = path.join(here, "..", "src", "cli.ts");
const fixtures = path.join(here, "fixtures");

test("parseArgs: positionals, value flags, booleans", () => {
  const { positional, flags } = parseArgs([
    "dir",
    "--agent",
    "m1",
    "--judge",
    "m2",
    "--config",
    "provider.json",
    "--all",
  ]);

  assert.deepEqual(positional, ["dir"]);
  assert.equal(flags.get("--agent"), "m1");
  assert.equal(flags.get("--judge"), "m2");
  assert.equal(flags.get("--config"), "provider.json");
  assert.equal(flags.get("--all"), true);
});

test("parseArgs: a flag cannot consume a following flag as its value", () => {
  assert.throws(() => parseArgs(["--agent", "--all"]), /--agent needs a value/);
  assert.throws(() => parseArgs(["--judge"]), /--judge needs a value/);
  assert.throws(() => parseArgs(["--root"]), /--root needs a value/);
});

test("parseArgs: unknown and repeated flags are rejected", () => {
  assert.throws(() => parseArgs(["--nope"]), /unknown flag: --nope/);
  assert.throws(() => parseArgs(["--judge=other"]), /unknown flag/);

  for (const flag of ["--agent", "--judge", "--config", "--root", "--trials", "--invocation"]) {
    assert.throws(() => parseArgs([flag, "a", flag, "b"]), new RegExp(`${flag} may only be`));
  }
});

test("resolveRoot: defaults to cwd, --root overrides and is absolutized", () => {
  assert.equal(resolveRoot(new Map()), process.cwd());
  assert.equal(resolveRoot(new Map([["--root", "/tmp/some-repo"]])), "/tmp/some-repo");
  assert.equal(resolveRoot(new Map([["--root", "."]])), process.cwd());
  assert.equal(resolveRoot(parseArgs(["--root", "/tmp/x"]).flags), "/tmp/x");
});

test("stateDirs: results stay in the root, scratch lives outside it", () => {
  const d = stateDirs("/tmp/repo");
  assert.equal(d.results, "/tmp/repo/.agent-plugin-stuff/results");
  assert.equal(d.scorecards, "/tmp/repo/.agent-plugin-stuff/scorecards");
  const tmp = fs.realpathSync(os.tmpdir());
  assert.equal(path.dirname(d.scratch), tmp);
  assert.equal(path.relative("/tmp/repo", d.scratch).startsWith(".."), true);
  assert.equal(stateDirs("/tmp/repo").scratch, d.scratch, "stable per root");
  assert.notEqual(stateDirs("/tmp/other").scratch, d.scratch, "distinct per root");
  assert.notEqual(
    stateDirs("/tmp/repo", 1001).scratch,
    stateDirs("/tmp/repo", 1002).scratch,
    "distinct per user on a shared temp dir",
  );
});

test("toolVersion: reads the installed package version", () => {
  const installed = JSON.parse(
    fs.readFileSync(path.join(here, "..", "package.json"), "utf8"),
  ).version;

  assert.equal(toolVersion(), installed);
});

test("runNameFor: readable, safe in a file name, and tied to the whole identity", () => {
  const dir = "/repo/evals/demo/basic";
  const model = "ollama-cloud/deepseek-v4.1-flash:1214#high";
  assert.match(
    runNameFor(dir, model, "auto"),
    /^demo--basic--ollama-cloud-deepseek-v4\.1-flash-1214-high--auto--[0-9a-f]{12}$/,
  );

  for (const wrong of [
    "/repo/not-a-scenario",
    "/repo/evals/demo",
    "/repo/skills/demo/evals/basic",
  ]) {
    assert.throws(
      () => runNameFor(wrong, model, "auto"),
      /want <root>\/evals\/<skill>\/<scenario>/,
    );
  }

  const long = runNameFor(`/repo/evals/demo/${"é-".repeat(80)}`, model, "auto");
  assert.ok(Buffer.byteLength(`${long}.json.attempt`) <= 255);
});

test("run names are unique across separators, agents and variants", () => {
  const parts = [
    "a",
    "-a",
    "a-",
    "a--",
    "--a",
    "a-b",
    "a--b",
    "a:b",
    "a#b",
    "control",
    "a--control",
  ];

  const agents = ["p/m", "p/m#a", "p/m:a", "p/m-a", "p-m/a", "p/m/a"];
  const names = new Map<string, string>();

  for (const skill of parts) {
    for (const scenario of parts) {
      for (const agent of agents) {
        for (const variant of ["control", "named", "auto"] as const) {
          const id = JSON.stringify([skill, scenario, agent, variant]);
          const name = runNameFor(`/repo/evals/${skill}/${scenario}`, agent, variant);
          assert.match(name, /^[A-Za-z0-9._-]+$/);
          assert.equal(names.get(name), undefined, `${id} collides with ${names.get(name)}`);
          names.set(name, id);
        }
      }
    }
  }
});

function graded(score: number, success: boolean, extra: object = {}) {
  return {
    score,
    success,
    gradingResult: {
      componentResults: [
        { score, pass: success, metadata: { assertionSet: { type: "assert-set" } } },
        { score: 1, pass: true, assertion: { type: "skill-used" } },
      ],
    },
    ...extra,
  };
}

const USAGE = {
  steps: 4,
  first_step_input: 1000,
  peak_step_input: 1500,
  fresh_input: 400,
  cache_write: 1200,
  cache_read: 3400,
  output: 90,
};

const { steps, ...TOKENS } = USAGE;

const MEASURED = {
  latency_ms: 1200,
  steps,
  tool_calls: 3,
  skills_loaded: { demo: 1, near: 1 },
  left_running: 1,
  tokens: TOKENS,
  judge_tokens: 40,
  cost: 0.125,
};

function writeMeta(dir: string, name: string, meta: object = {}): void {
  const [skill, scenario] = name.split("--");
  fs.writeFileSync(
    path.join(dir, `${name}.meta.json`),
    JSON.stringify({
      skills_tree_sha: "sha1",
      skill,
      scenario,
      agent: AGENT,
      variant: "auto",
      skill_use: "required",
      judge: JUDGE,
      trials: 1,
      isolated: false,
      opencode_version: "2.99.99",
      ...meta,
    }),
  );
}

function writeResult(
  dir: string,
  name: string,
  score: number,
  success: boolean,
  meta: object = {},
): void {
  const result = graded(score, success, {
    latencyMs: 1200,
    cost: 0.125,
    tokenUsage: { total: 100, assertions: { total: 40 } },
    response: {
      metadata: {
        toolCalls: [{}, {}, {}],
        usage: USAGE,
        skills: ["demo", "near"],
        left_running: true,
      },
    },
  });

  fs.writeFileSync(
    path.join(dir, `${name}.json`),
    JSON.stringify({ results: { results: [result] } }),
  );
  writeMeta(dir, name, meta);
}

test("reduceResults: the identity comes from the sidecar, whatever the file is called", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-identity-"));

  try {
    const scenario = "50%--done".repeat(20);
    const name = runNameFor(`/repo/evals/demo/${scenario}`, AGENT, "named");
    writeResult(dir, name, 0.9, true, { skill: "demo", scenario, variant: "named" });
    const [e] = reduceResults(dir, false).entries;
    assert.deepEqual([e.skill, e.scenario, e.agent, e.variant], ["demo", scenario, AGENT, "named"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reduceResults: valid, malformed, and unattested results", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-test-"));

  try {
    writeResult(dir, "skillx--scen-a", 0.9, true);
    writeResult(dir, "skillx--scen-b", 0.4, false, { skills_tree_sha: "sha2" });
    writeResult(dir, "skillx--no-sidecar", 0.9, true);
    fs.rmSync(path.join(dir, "skillx--no-sidecar.meta.json"));
    writeResult(dir, "skillx--old-sidecar", 0.9, true, { variant: "skill" });
    fs.writeFileSync(path.join(dir, "broken.json"), "{not json");
    fs.writeFileSync(path.join(dir, "not-a-result.json"), JSON.stringify({ foo: 1 }));

    assert.throws(() => reduceResults(dir, false), /multiple skills-tree revisions/);

    const mixed = reduceResults(dir, true);
    assert.equal(mixed.treeSha, "mixed");
    assert.deepEqual(mixed.skipped, [
      "broken.json",
      "not-a-result.json",
      "skillx--no-sidecar.json",
      "skillx--old-sidecar.json",
    ]);
    assert.deepEqual(mixed.entries, [
      { ...entry("skillx", "scen-a", 0.9), ...MEASURED },
      { ...entry("skillx", "scen-b", 0.4, "sha2"), ...MEASURED },
    ]);

    writeMeta(dir, "skillx--scen-b");
    const uniform = reduceResults(dir, false);
    assert.equal(uniform.treeSha, "sha1");
    assert.equal(uniform.entries.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reduceResults: skips transport errors but retains graded failures", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-test-"));

  try {
    for (const [name, error, stats] of [
      ["transport", "fixture transport failure", { successes: 0, failures: 0, errors: 1 }],
      ["stats-only", undefined, { successes: 0, failures: 0, errors: 1 }],
      ["no-stats", "fixture transport failure", undefined],
      ["graded", "Aggregate score 0 < 0.7 threshold", { successes: 0, failures: 1, errors: 0 }],
    ] as const) {
      fs.writeFileSync(
        path.join(dir, `demo--${name}.json`),
        JSON.stringify({
          results: { results: [graded(0, false, { error })], stats },
        }),
      );
      writeMeta(dir, `demo--${name}`);
    }

    const reduced = reduceResults(dir, false);
    assert.deepEqual(reduced.skipped, [
      "demo--no-stats.json",
      "demo--stats-only.json",
      "demo--transport.json",
    ]);
    assert.deepEqual(
      reduced.entries.map(({ scenario, score, pass }) => ({ scenario, score, pass })),
      [{ scenario: "graded", score: 0, pass: false }],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reduceResults: skips malformed result rows and tolerates absent stats", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-test-"));

  try {
    for (const [index, raw] of [
      null,
      { results: null },
      { results: { results: null } },
      { results: { results: [null] } },
    ].entries()) {
      fs.writeFileSync(path.join(dir, `malformed-${index}.json`), JSON.stringify(raw));
      writeMeta(dir, `malformed-${index}`, { skill: "demo", scenario: String(index) });
    }

    fs.writeFileSync(
      path.join(dir, "demo--graded.json"),
      JSON.stringify({
        results: { results: [graded(0.9, true)], stats: null },
      }),
    );
    writeMeta(dir, "demo--graded");
    const reduced = reduceResults(dir, false);
    assert.deepEqual(reduced.skipped, [
      "malformed-0.json",
      "malformed-1.json",
      "malformed-2.json",
      "malformed-3.json",
    ]);
    assert.equal(reduced.entries.length, 1);
    assert.equal(reduced.entries[0].score, 0.9);
    assert.equal(reduced.entries[0].pass, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reduceResults: empty directory", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-test-"));
  const r = reduceResults(dir, false);
  assert.equal(r.treeSha, "none");
  assert.deepEqual(r.entries, []);
  assert.deepEqual(r.skipped, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("supportsEvalCommand accepts OpenCode 2 and later", () => {
  assert.equal(supportsEvalCommand(undefined), false);
  assert.equal(supportsEvalCommand("1.2.3"), false);
  assert.equal(supportsEvalCommand("2.99.99"), true);
  assert.equal(supportsEvalCommand("3.0.0"), true);
});

test("parsePositiveInt validates values", () => {
  assert.equal(parsePositiveInt("--trials", "80"), 80);

  for (const raw of ["abc", "-3", "0", "Infinity", "2.5"]) {
    assert.throws(() => parsePositiveInt("--trials", raw), /--trials must be a positive integer/);
  }
});

test("run and sweep reject a wrong command line before an eval starts", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-flags-"));

  try {
    const config = providerConfig(root);
    const models = ["--agent", AGENT, "--judge", JUDGE];

    for (const [args, message] of [
      [["--judge", JUDGE, "--config", config], /--agent must be provider\/model.*got nothing/],
      [["--agent", AGENT, "--config", config], /--judge must be provider\/model.*got nothing/],
      [["--agent", "claude-opus-5-6", "--judge", JUDGE], /--agent must be provider\/model/],
      [["--agent", "p/m#", "--judge", JUDGE], /--agent must be provider\/model/],
      [["--agent", "p/m#a#b", "--judge", JUDGE], /--agent must be provider\/model/],
      [models, /--config or SKILLCHECK_OPENCODE_CONFIG/],
      [[...models, "--harness", "codex"], /unknown flag: --harness/],
      [
        [...models, "--config", config, "--invocation", "skill"],
        /must be named or auto, got "skill"/,
      ],
      [
        [...models, "--config", config, "--invocation", "auto", "--control"],
        /--control installs no skill, so it takes no --invocation/,
      ],
      [[...models, "--agent-effort", "low"], /unknown flag: --agent-effort/],
      [[...models, "--judge-effort", "low"], /unknown flag: --judge-effort/],
      [[...models, "--max-turns", "2"], /unknown flag: --max-turns/],
    ] as const) {
      for (const command of [["run", "missing-scenario"], ["sweep"]]) {
        const r = runCli([...command, "--root", root, ...args], { SKILLCHECK_OPENCODE_CONFIG: "" });
        assert.equal(r.rc, 1, r.stderr);
        assert.match(r.stderr, message);
      }
    }

    assert.equal(fs.existsSync(path.join(root, ".agent-plugin-stuff")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("run and sweep stop before an eval when OpenCode cannot run the models", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-preflight-"));

  try {
    const env = {
      PATH: fakeOpencode(root),
      SKILLCHECK_OPENCODE_CONFIG: providerConfig(root),
      SKILLCHECK_TEST_KEY: KEY,
    };

    const models = ["--agent", AGENT, "--judge", "mock/judge-model#nope"];

    for (const command of [["run", "missing-scenario"], ["sweep"]]) {
      const args = [...command, "--root", root, ...models];
      const variant = runCli(args, env);
      assert.equal(variant.rc, 1);
      assert.match(variant.stderr, /^--judge mock\/judge-model#nope: Variant unavailable for/);

      const unset = runCli(args, { ...env, SKILLCHECK_TEST_KEY: "" });
      assert.equal(unset.rc, 1);
      assert.match(unset.stderr, /needs the environment variable SKILLCHECK_TEST_KEY/);

      const absent = runCli(args, { ...env, PATH: "/usr/bin:/bin" });
      assert.equal(absent.rc, 2);
      assert.match(absent.stderr, /^missing eval command: opencode 2 or later\n/);
      assert.match(absent.stderr, /npm install --global @opencode\/cli/);

      const old = path.join(root, "old");
      const outdated = runCli(args, { ...env, PATH: fakeOpencode(old, "", "1.2.3") });
      assert.equal(outdated.rc, 2);
      assert.match(outdated.stderr, /^missing eval command: opencode 2 or later, found 1\.2\.3$/m);
    }

    assert.equal(fs.existsSync(path.join(root, ".agent-plugin-stuff")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function errorOf(v: Verdict): string {
  return "error" in v ? v.error : "";
}

test("classifyResult: an errored test is never a scored FAIL", () => {
  const errored = {
    results: {
      results: [
        {
          score: 0,
          success: false,
          error: "opencode could not start: spawn opencode ENOENT",
        },
      ],
      stats: { successes: 0, failures: 0, errors: 1 },
    },
  };

  assert.match(errorOf(classifyResult(errored)), /could not start/);
});

test("classifyResult: stats-only errors, missing results, and unusable scores", () => {
  const statsOnly = {
    results: {
      results: [{ score: 0, success: false }],
      stats: { successes: 0, failures: 0, errors: 1 },
    },
  };

  assert.match(errorOf(classifyResult(statsOnly)), /nothing graded/);

  assert.match(errorOf(classifyResult({ results: { results: [] } })), /no result/);
  assert.match(errorOf(classifyResult(undefined)), /no result/);
  assert.match(
    errorOf(classifyResult({ results: { results: [{ score: "nope", success: false }] } })),
    /no usable score/,
  );
});

test("classifyResult: a graded fail carrying the threshold reason is FAIL, not ERROR", () => {
  const gradedFail = {
    results: {
      results: [graded(0.62, false, { error: "Aggregate score 0.62 < 0.7 threshold" })],
      stats: { successes: 0, failures: 1, errors: 0 },
    },
  };

  assert.deepEqual(classifyResult(gradedFail), {
    trials: [{ score: 0.62, pass: false, skillUsed: true }],
  });

  const noStats = {
    results: { results: [{ score: 0, success: false, error: "provider blew up" }] },
  };

  assert.match(errorOf(classifyResult(noStats)), /provider blew up/);
});

const gradedRun = (score: number, success: boolean) => ({
  results: {
    results: [graded(score, success)],
    stats: { successes: success ? 1 : 0, failures: success ? 0 : 1, errors: 0 },
  },
});

test("classifyResult: graded verdicts still pass through untouched", () => {
  assert.deepEqual(classifyResult(gradedRun(0.91, true)), {
    trials: [{ score: 0.91, pass: true, skillUsed: true }],
  });
  assert.deepEqual(classifyResult(gradedRun(0, false)), {
    trials: [{ score: 0, pass: false, skillUsed: true }],
  });
});

function entry(skill: string, scenario: string, score: number, sha = "sha1"): ScorecardEntry {
  const pass = score >= 0.7;

  return {
    skill,
    scenario,
    agent: AGENT,
    variant: "auto",
    skill_use: "required",
    skills_tree_sha: sha,
    trials: 1,
    pass,
    passes: pass ? 1 : 0,
    pass_rate: pass ? 1 : 0,
    score,
    score_min: score,
    score_spread: 0,
    skill_used: 1,
    skill_used_rate: 1,
    noisy: false,
    required_failed: {},
    judge: JUDGE,
    isolated: false,
    opencode_version: "2.99.99",
    latency_ms: 1000,
    steps: 1,
    tool_calls: 0,
    skills_loaded: {},
    left_running: 0,
    tokens: { ...TOKENS, output: 1 },
    judge_tokens: 0,
    cost: 0,
  };
}

test("mergeScorecard: a partial rerun updates its rows and carries the rest", () => {
  const existing = [entry("a", "one", 0.5), entry("b", "two", 0.9), entry("c", "three", 0.8)];
  const fresh = [entry("a", "one", 0.95)];
  const merged = mergeScorecard(existing, fresh);

  assert.equal(merged.entries.length, 3, "no committed entry may be dropped");
  assert.equal(merged.carried, 2);
  assert.equal(merged.entries.find((e) => e.skill === "a")?.score, 0.95, "the rerun wins");
  assert.equal(
    merged.entries.find((e) => e.skill === "b")?.score,
    0.9,
    "the untouched entry survives",
  );
  assert.deepEqual(
    merged.entries.map((e) => e.skill),
    ["a", "b", "c"],
    "deterministic order",
  );
});

test("mergeScorecard: agent and variant are part of the identity, empty cases are stable", () => {
  const one = entry("a", "one", 0.5);
  const other: ScorecardEntry = { ...one, agent: "mock/agent-model#low", score: 0.6 };
  const control: ScorecardEntry = { ...one, variant: "control", score: 0.1 };
  const merged = mergeScorecard([one], [other, control]);
  assert.equal(merged.entries.length, 3, "one scenario on two agents and a control are three rows");
  assert.equal(merged.carried, 1);

  assert.deepEqual(mergeScorecard([], []).entries, []);
  assert.equal(mergeScorecard([], [one]).carried, 0);
});

test("treeShaOf: uniform, mixed, and empty", () => {
  assert.equal(treeShaOf([entry("a", "one", 0.5), entry("b", "two", 0.5)]), "sha1");
  assert.equal(treeShaOf([entry("a", "one", 0.5), entry("b", "two", 0.5, "sha2")]), "mixed");
  assert.equal(treeShaOf([]), "none");
});

function seedScorecards(dir: string, original: string): Array<string> {
  const now = Date.now();

  const paths = [now, now + 86_400_000].map((time) =>
    path.join(dir, `${new Date(time).toISOString().slice(0, 10)}.json`),
  );

  for (const out of paths) {
    fs.writeFileSync(out, original);
  }

  return paths;
}

for (const mode of [
  "nonzero-empty",
  "empty",
  "malformed",
  "nonzero-scored",
  "error-json",
] as const) {
  test(`run: ${mode} rerun cannot refresh an old scorecard`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-run-"));

    try {
      fs.cpSync(path.join(fixtures, "clean"), root, { recursive: true });
      fs.renameSync(
        path.join(root, "evals", "demo", "basic"),
        path.join(root, "evals", "demo", "basic.attempt"),
      );
      execFileSync("git", ["init", "--quiet", root]);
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
      const dirs = stateDirs(root);
      fs.mkdirSync(dirs.results, { recursive: true });
      fs.mkdirSync(dirs.scorecards, { recursive: true });
      const original = JSON.stringify({ scenarios: [entry("demo", "basic.attempt", 0.9)] });
      const paths = seedScorecards(dirs.scorecards, original);
      const scenario = path.join(root, "evals", "demo", "basic.attempt");
      const name = runNameFor(scenario, AGENT, "auto");
      const resultPath = path.join(dirs.results, `${name}.json`);
      const meta = path.join(dirs.results, `${name}.meta.json`);
      writeResult(dirs.results, name, 0.9, true);
      const fake = path.join(root, "fake.mjs");
      const preload = path.join(root, "preload.mjs");
      fs.writeFileSync(
        preload,
        `import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const spawn = cp.spawnSync;
cp.spawnSync = (command, args, options) => spawn(command, command === process.execPath ? [${JSON.stringify(fake)}, ...args.slice(1)] : args, options);
syncBuiltinESMExports();
`,
      );

      const setChild = (behavior: string) =>
        fs.writeFileSync(
          fake,
          `import fs from "node:fs";
const out = process.argv[process.argv.indexOf("-o") + 1];
const mode = ${JSON.stringify(behavior)};
if (mode === "malformed") fs.writeFileSync(out, "not JSON");
if (mode === "error-json") fs.writeFileSync(out, JSON.stringify({results:{results:[{error:"transport failure"}],stats:{successes:0,failures:0,errors:1}}}));
if (mode === "nonzero-scored" || mode === "success") fs.writeFileSync(out, JSON.stringify({ results: { results: [${JSON.stringify(graded(0.95, true))}] } }));
process.exit(mode.startsWith("nonzero") ? 1 : 0);
`,
        );

      const invoke = (args: Array<string>) =>
        spawnSync(
          process.execPath,
          ["--import", preload, cli, ...args, "--root", root, "--agent", AGENT, "--judge", JUDGE],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              PATH: fakeOpencode(root),
              SKILLCHECK_OPENCODE_CONFIG: providerConfig(root),
              SKILLCHECK_TEST_KEY: KEY,
            },
          },
        );

      setChild(mode);
      const failed = invoke(["run", scenario]);
      assert.equal(failed.status, 2, failed.stderr);
      assert.match(failed.stderr, /ERROR demo--basic.attempt/);
      assert.equal(fs.existsSync(meta), false);

      const summary = runCli(["summarize", "--root", root]);
      assert.equal(summary.rc, 1, summary.stdout);
      assert.match(summary.stderr, /skipped rerun/);

      for (const out of paths) {
        assert.equal(fs.readFileSync(out, "utf8"), original);
      }

      if (mode === "empty" || mode === "nonzero-empty" || mode === "error-json") {
        assert.equal(fs.existsSync(resultPath), mode === "error-json");
        const retry = invoke(["sweep"]);
        assert.equal(retry.status, 2, retry.stderr);
        assert.match(retry.stdout, /ERROR demo--basic.attempt/);
        assert.doesNotMatch(retry.stdout, /SKIP/);
      }

      setChild("success");
      const passed = invoke(["run", scenario]);
      assert.equal(passed.status, 0, passed.stderr);
      assert.equal(fs.existsSync(meta), true);
      const reduced = reduceResults(dirs.results, false);
      assert.deepEqual(reduced.skipped, []);
      assert.equal(reduced.entries[0].score, 0.95);
      assert.equal(runCli(["summarize", "--root", root]).rc, 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(stateDirs(root).scratch, { recursive: true, force: true });
    }
  });
}

test("summarize: a failed rerun blocks its own agent's old score and no other's", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-summary-"));

  try {
    const dirs = stateDirs(root);
    fs.mkdirSync(dirs.results, { recursive: true });
    fs.mkdirSync(dirs.scorecards, { recursive: true });

    const original = JSON.stringify({
      scenarios: [entry("a", "one", 0.9), entry("b", "two", 0.8)],
    });

    const paths = seedScorecards(dirs.scorecards, original);
    const name = "a--one";
    writeResult(dirs.results, name, 0.9, true);
    const attempt = path.join(dirs.results, `${name}.json.attempt`);
    const identity = { skill: "a", scenario: "one", agent: AGENT, variant: "auto" };
    fs.writeFileSync(attempt, JSON.stringify(identity));

    for (const graded of [true, false]) {
      if (!graded) {
        fs.rmSync(path.join(dirs.results, `${name}.json`));
        fs.rmSync(path.join(dirs.results, `${name}.meta.json`));
      }

      const refused = runCli(["summarize", "--root", root, "--allow-mixed"]);
      assert.equal(refused.rc, 1);
      assert.match(refused.stderr, /skipped rerun.*refusing to carry/);

      for (const out of paths) {
        assert.equal(fs.readFileSync(out, "utf8"), original);
      }
    }

    fs.writeFileSync(attempt, JSON.stringify({ ...identity, agent: "mock/agent-model#low" }));
    assert.equal(runCli(["summarize", "--root", root]).rc, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const mode of ["reject", "override", "replace"] as const) {
  test(`summarize: ${mode} retained rows from another revision`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-summary-"));

    try {
      const dirs = stateDirs(root);
      fs.mkdirSync(dirs.results, { recursive: true });
      fs.mkdirSync(dirs.scorecards, { recursive: true });

      const original = JSON.stringify({
        skills_tree_sha: "old",
        scenarios: [entry("a", "one", 0.5, "old"), entry("b", "two", 0.9, "old")],
      });

      const paths = seedScorecards(dirs.scorecards, original);
      fs.writeFileSync(path.join(dirs.results, "unrelated--malformed.json"), "not JSON");
      writeResult(dirs.results, "a--one", 0.95, true, { skills_tree_sha: "new" });

      if (mode === "replace") {
        writeResult(dirs.results, "b--two", 0.8, true, { skills_tree_sha: "new" });
      }

      const result = runCli([
        "summarize",
        "--root",
        root,
        ...(mode === "override" ? ["--allow-mixed"] : []),
      ]);

      if (mode === "reject") {
        assert.equal(result.rc, 1);
        assert.match(result.stderr, /multiple skills-tree revisions.*--allow-mixed/);

        for (const out of paths) {
          assert.equal(fs.readFileSync(out, "utf8"), original);
        }
      } else {
        assert.equal(result.rc, 0, result.stderr);
        const out = paths.find((file) => fs.readFileSync(file, "utf8") !== original);
        assert.ok(out, "summarize must replace one dated scorecard");
        const scorecard = JSON.parse(fs.readFileSync(out, "utf8"));
        assert.equal(scorecard.skills_tree_sha, mode === "override" ? "mixed" : "new");
        assert.deepEqual(
          scorecard.scenarios,
          [
            entry("a", "one", 0.95, "new"),
            entry("b", "two", mode === "override" ? 0.9 : 0.8, mode === "override" ? "old" : "new"),
          ].map((e, i) => (i === 0 || mode === "replace" ? { ...e, ...MEASURED } : e)),
        );
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test("generateRun: agent and judge run on OpenCode, and only the agent gets the skill", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-scratch-"));

  try {
    const src = path.join(here, "..", "src");

    const { configPath, name, ...identity } = generateRun(
      path.join(fixtures, "clean", "evals", "demo", "basic"),
      { agent: AGENT, judge: JUDGE, config: "/operator/provider.json" },
      {
        scratchDir: path.join(dir, "scratch"),
        transformPath: path.join(src, "transform.ts"),
        providerPath: path.join(src, "opencode-provider.ts"),
        skillEvidencePath: path.join(src, "skill-evidence.ts"),
        runCheckPath: path.join(src, "run-check.ts"),
      },
    );

    assert.match(name, /^demo--basic--mock-agent-model-high--auto--/);
    assert.deepEqual(identity, {
      skill: "demo",
      scenario: "basic",
      variant: "auto",
      skill_use: "required",
    });

    const runDir = path.dirname(configPath);
    const workdir = path.join(runDir, "trial-1", "workdir");
    const id = `file://${path.join(src, "opencode-provider.ts")}`;
    const common = { config: "/operator/provider.json" };
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.deepEqual(config.providers, [
      {
        id,
        config: { ...common, role: "agent", model: AGENT, dir: path.join(runDir, "trial-1") },
        label: "trial-1",
      },
    ]);
    assert.deepEqual(config.defaultTest.options.provider, {
      id,
      config: { ...common, role: "judge", model: JUDGE, dir: path.join(runDir, "judge") },
    });
    assert.equal(fs.statSync(path.join(runDir, "judge")).mode & 0o777, 0o700);
    assert.deepEqual(config.tests[0].assert[1], {
      type: "javascript",
      value: `file://${path.join(src, "skill-evidence.ts")}`,
      metric: "skill-used",
      config: { skill: "demo", required: true },
    });

    assert.doesNotMatch(
      path.relative(dir, workdir),
      /demo|basic|mock|model|auto/,
      "the agent sees its path, which must not tell it what is measured",
    );
    const skill = path.join(workdir, ".opencode", "skills", "demo");
    assert.ok(fs.existsSync(path.join(skill, "SKILL.md")));

    const manifest = JSON.parse(
      fs.readFileSync(path.join(runDir, "trial-1", "manifest.json"), "utf8"),
    );

    assert.deepEqual(Object.keys(manifest), ["note.md"], "inputs only, never the skill");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolvePackageDir: installed peers resolve, absent packages are undefined", () => {
  const dir = resolvePackageDir("promptfoo");
  assert.ok(dir !== undefined);
  assert.ok(fs.existsSync(path.join(dir, "package.json")));
  assert.equal(resolvePackageDir("@uinaf/no-such-package-ever"), undefined);
});

function runCli(
  args: Array<string>,
  env: NodeJS.ProcessEnv = {},
  cwd?: string,
): { rc: number; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });

  return { rc: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

test("lint: clean fixture tree passes, dot-dirs are not packages", () => {
  const r = runCli(["lint", path.join(fixtures, "clean")]);
  assert.equal(r.rc, 0, r.stderr);
  assert.match(r.stdout, /skill lint: 2 package\(s\) clean/);
});

test("lint: broken fixture tree fails with each finding named", () => {
  const r = runCli(["lint", path.join(fixtures, "broken")]);
  assert.equal(r.rc, 1);
  assert.match(r.stderr, /unknown frontmatter key: category/);
  assert.match(r.stderr, /frontmatter name "mismatched" != directory wrongname/);
  assert.match(r.stderr, /disable-model-invocation must be the literal boolean true/);
  assert.match(r.stderr, /link target does not exist: does-not-exist\.md/);
  assert.match(r.stderr, /^evals\/wrongname\/leak\/task\.md: task names skill wrongname$/m);
  assert.match(r.stderr, /^evals\/wrongname\/\.dotted\/task\.md: task names skill wrongname$/m);
  assert.match(
    r.stderr,
    /^skills\/wrongname\/evals: scenarios live in evals\/<skill>\/<scenario>\/, not in the skill$/m,
  );
  assert.match(r.stderr, /^evals\/renamed\/orphan: no skill renamed beside this evals directory$/m);
  assert.match(r.stderr, /skill lint: 8 error\(s\) across 1 package\(s\)/);
  const findings = r.stderr.trim().split("\n").slice(0, -1);
  assert.equal(findings.length, 8);

  for (const line of findings) {
    assert.match(line, /^(?:skills|evals)\/\S+: \S/);
  }
});

test("lint: a criteria.json that run would reject is a finding on that file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-criteria-"));

  try {
    fs.cpSync(path.join(fixtures, "clean"), dir, { recursive: true });
    const evals = path.join(dir, "evals", "demo");
    const good = fs.readFileSync(path.join(evals, "basic", "criteria.json"), "utf8");
    const base = JSON.parse(good);
    const item = { name: "outcome-first", description: "Opens with the outcome.", max_score: 2 };

    const without = (key: string) =>
      JSON.stringify({
        ...base,
        checklist: [item, Object.fromEntries(Object.entries(item).filter(([k]) => k !== key))],
      });

    const cases: Record<string, [string, string]> = {
      truncated: [good.slice(0, good.length / 2), "not valid JSON: "],
      "no-name": [without("name"), "checklist[1].name must be a non-empty string"],
      "no-description": [
        without("description"),
        "checklist[1].description must be a non-empty string",
      ],
      "no-max-score": [without("max_score"), "checklist[1].max_score must be a positive number"],
      "unknown-install": [
        JSON.stringify({ ...base, install: ["nope"] }),
        'install names "nope", not another skill under the root',
      ],
    };

    for (const [name, [text]] of Object.entries(cases)) {
      fs.cpSync(path.join(evals, "basic"), path.join(evals, name), { recursive: true });
      fs.writeFileSync(path.join(evals, name, "criteria.json"), text);
    }

    const r = runCli(["lint", dir]);
    assert.equal(r.rc, 1);
    const lines = r.stderr.trim().split("\n");
    assert.equal(
      lines.pop(),
      `skill lint: ${Object.keys(cases).length} error(s) across 2 package(s)`,
    );

    for (const [name, [, message]] of Object.entries(cases)) {
      const prefix = `evals/demo/${name}/criteria.json: `;
      const line = lines.find((l) => l.startsWith(prefix));
      assert.ok(line?.startsWith(prefix + message), `${name}: ${line}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("lint: --root is equivalent to the positional root", () => {
  const positional = runCli(["lint", path.join(fixtures, "clean")]);
  const flagged = runCli(["lint", "--root", path.join(fixtures, "clean")]);
  assert.equal(flagged.rc, 0, flagged.stderr);
  assert.equal(flagged.stdout, positional.stdout);
});

for (const [command, ...prefix] of [["plugincheck"], ["rulecheck", "lint"], ["cli", "lint"]]) {
  test(`${[command, ...prefix].join(" ")}: takes one root, positional or --root, never both`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-roots-"));

    try {
      const [clean, broken] = ["clean", "broken"].map((name) => path.join(dir, name));

      for (const [root, name, rule] of [
        [clean, "demo", "Keep it short.\n"],
        [broken, "other", "\n"],
      ]) {
        fs.mkdirSync(path.join(root, "rules"), { recursive: true });
        fs.mkdirSync(path.join(root, "skills", "demo"), { recursive: true });
        fs.writeFileSync(path.join(root, "rules", "style.md"), rule);
        fs.writeFileSync(
          path.join(root, "skills", "demo", "SKILL.md"),
          `---\nname: ${name}\ndescription: Demo\n---\n\nDemo.\n`,
        );
      }

      fs.writeFileSync(path.join(clean, "plugin.json"), '{"name":"demo","description":"Demo"}');
      const entry = path.join(here, "..", "src", `${command}.ts`);

      const lint = (...args: Array<string>) =>
        spawnSync(process.execPath, [entry, ...prefix, ...args], { cwd: dir, encoding: "utf8" });

      for (const args of [["clean"], ["--root", "clean"]]) {
        const r = lint(...args);
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /clean$/m);
      }

      for (const args of [["broken"], ["--root", "broken"]]) {
        const r = lint(...args);
        assert.equal(r.status, 1, r.stdout);
        assert.match(r.stderr, /lint: \d+ error\(s\)/);
      }

      for (const args of [
        ["clean", "--root", "broken"],
        ["--root", "broken", "clean"],
        ["clean", "--root", "clean"],
      ]) {
        const r = lint(...args);
        assert.equal(r.status, 1, `${args.join(" ")}: ${r.stdout}`);
        assert.equal(r.stdout, "");
        assert.match(r.stderr, /^pass the root once: .+ or --root .+, not both\nusage: /);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("lint: with no root, the current directory is the root", () => {
  const r = runCli(["lint"], {}, path.join(fixtures, "clean"));
  assert.equal(r.rc, 0, r.stderr);
  assert.match(r.stdout, /skill lint: 2 package\(s\) clean/);
});

test("lint: a root with no skills tree lints nothing and passes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-empty-"));
  const r = runCli(["lint", dir]);
  assert.equal(r.rc, 0, r.stderr);
  assert.match(r.stdout, /skill lint: 0 package\(s\) clean/);
  fs.rmSync(dir, { recursive: true, force: true });
});

for (const entry of ["src/cli.ts", "dist/cli.js"]) {
  test(`cli: invoked through a symlink, ${entry} still runs`, () => {
    const target = path.join(here, "..", entry);
    assert.equal(fs.existsSync(target), true, `${entry} must exist before the symlink smoke`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-bin-"));
    const link = path.join(dir, "skillcheck");
    fs.symlinkSync(target, link);

    const r = spawnSync(process.execPath, [link, "lint", path.join(fixtures, "clean")], {
      encoding: "utf8",
    });

    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /skill lint: 2 package\(s\) clean/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test("cli: unknown subcommands and stray lint arguments exit 1", () => {
  assert.equal(runCli(["nope"]).rc, 1);
  assert.match(runCli(["nope"]).stderr, /usage: skillcheck <lint\|run\|sweep\|summarize>/);
  assert.equal(runCli(["lint", "a", "b"]).rc, 1);
  assert.equal(runCli(["lint", "--bogus"]).rc, 1);
});

test("docs/usage.md defines the isolated-runs heading referenced by host-run warnings", () => {
  const usage = fs.readFileSync(path.join(here, "..", "docs", "usage.md"), "utf8");
  assert.match(usage, /^### Isolated runs$/m);
});

test("flags: a boolean cannot stand in for a value", () => {
  assert.throws(() => resolveRoot(new Map([["--root", true]])), /--root needs a value/);
  const flags = parseArgs(["--agent", AGENT, "--judge", JUDGE, "--config", "p.json"]).flags;
  flags.set("--trials", true);
  assert.throws(() => runOptions(flags), /--trials needs a value/);
});

test("toolVersion: refuses a package manifest without a string version", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-package-"));

  try {
    const file = path.join(dir, "package.json");
    fs.writeFileSync(file, JSON.stringify({ version: 7 }));
    assert.throws(() => toolVersion(file), /version/);
    fs.writeFileSync(file, "[]");
    assert.throws(() => toolVersion(file), /JSON object/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reduceResults: skips a sidecar whose fields have the wrong shape", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-meta-"));

  try {
    writeResult(dir, "demo--basic", 0.9, true, { opencode_version: 2 });
    const reduced = reduceResults(dir, false);
    assert.deepEqual(reduced.skipped, ["demo--basic.json"]);
    assert.deepEqual(reduced.entries, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("summarize: refuses a scorecard row that is not a full result", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-scorecard-"));

  try {
    const dirs = stateDirs(root);
    fs.mkdirSync(dirs.results, { recursive: true });
    fs.mkdirSync(dirs.scorecards, { recursive: true });
    writeResult(dirs.results, "demo--basic", 0.9, true);

    const { score: _score, ...malformed } = entry("demo", "basic", 0.9);

    const card = path.join(dirs.scorecards, `${new Date().toISOString().slice(0, 10)}.json`);

    fs.writeFileSync(card, JSON.stringify({ scenarios: [malformed] }));
    const r = runCli(["summarize", "--root", root]);
    assert.equal(r.rc, 1, r.stdout);
    assert.match(r.stderr, /was written by an older version; move it away/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("summarize: accepts a v5.0.0-shaped scorecard row", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-v500-scorecard-"));

  try {
    const dirs = stateDirs(root);
    fs.mkdirSync(dirs.results, { recursive: true });
    fs.mkdirSync(dirs.scorecards, { recursive: true });

    const row = { ...entry("demo", "basic", 0.9), opencode_version: "2.6.7" };

    const card = path.join(dirs.scorecards, `${new Date().toISOString().slice(0, 10)}.json`);

    fs.writeFileSync(
      card,
      JSON.stringify({
        ran_at: "2026-01-01T00:00:00.000Z",
        skills_tree_sha: "sha1",
        scenarios: [row],
      }),
    );
    const r = runCli(["summarize", "--root", root]);
    assert.equal(r.rc, 0, r.stderr);
    const written = JSON.parse(fs.readFileSync(card, "utf8"));
    assert.deepEqual(written.scenarios, [row]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("reduceResults: ignores malformed per-trial metadata", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-row-metadata-"));

  try {
    const result = graded(0.9, true, {
      response: { metadata: { toolCalls: "three", skills: "demo", usage: "bad" } },
    });

    fs.writeFileSync(
      path.join(dir, "demo--basic.json"),
      JSON.stringify({ results: { results: [result] } }),
    );
    writeMeta(dir, "demo--basic");
    const [e] = reduceResults(dir, false).entries;
    assert.deepEqual([e.tool_calls, e.skills_loaded, e.steps], [0, {}, 0]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("classifyResult: malformed stats cannot hide a row error", () => {
  const row = graded(0.9, true, { error: "provider failed" });

  const verdict = classifyResult({
    results: {
      results: [row],
      stats: { successes: 1, failures: 0, errors: "0" },
    },
  });

  assert.deepEqual(verdict, { error: "provider failed" });
});

test("classifyResult: a malformed count cannot hide the error count", () => {
  const verdict = classifyResult({
    results: {
      results: [graded(0.9, true)],
      stats: { successes: "0", failures: 0, errors: 1 },
    },
  });

  assert.deepEqual(verdict, {
    error: "promptfoo reported an errored test with nothing graded",
  });
});
