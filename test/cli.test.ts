import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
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
  stateDirs,
  toolVersion,
  treeShaOf,
} from "../src/cli.ts";
import type { ScorecardEntry, Verdict } from "../src/cli.ts";
import {
  generateRun,
  requiredEvalPackages,
  resolvePackageDir,
  runNameFor,
  sdkNodeModulesDir,
} from "../src/scenario.ts";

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
    "--harness",
    "codex",
    "--all",
  ]);

  assert.deepEqual(positional, ["dir"]);
  assert.equal(flags.get("--agent"), "m1");
  assert.equal(flags.get("--judge"), "m2");
  assert.equal(flags.get("--harness"), "codex");
  assert.equal(flags.get("--all"), true);
});

test("parseArgs: a flag cannot consume a following flag as its value", () => {
  assert.throws(() => parseArgs(["--agent", "--all"]), /--agent needs a value/);
  assert.throws(() => parseArgs(["--judge"]), /--judge needs a value/);
  assert.throws(() => parseArgs(["--root"]), /--root needs a value/);
});

test("parseArgs: unknown flags are rejected", () => {
  assert.throws(() => parseArgs(["--nope"]), /unknown flag: --nope/);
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

test("runNameFor: harness-aware result names", () => {
  const dir = "/repo/skills/slopspec/evals/single-item-minimality";
  assert.equal(runNameFor(dir, "claude"), "slopspec--single-item-minimality");
  assert.equal(runNameFor(dir, "codex"), "slopspec--single-item-minimality--codex");
  assert.equal(runNameFor(dir, "grok"), "slopspec--single-item-minimality--grok");
  assert.throws(() => runNameFor("/repo/not-a-scenario", "claude"), /not a scenario dir/);
  const claude = runNameFor("/repo/skills/demo/evals/basic--grok", "claude");
  const grok = runNameFor("/repo/skills/demo/evals/basic", "grok");
  assert.notEqual(claude, grok);
  assert.notEqual(
    runNameFor("/repo/skills/a--b/evals/c", "claude"),
    runNameFor("/repo/skills/a/evals/b--c", "claude"),
  );
  assert.notEqual(
    runNameFor("/repo/skills/a---/evals/b", "claude"),
    runNameFor("/repo/skills/a--/evals/-b", "claude"),
  );
  assert.notEqual(
    runNameFor("/repo/skills/a-/evals/b", "claude"),
    runNameFor("/repo/skills/a/evals/-b", "claude"),
  );
  assert.equal(
    runNameFor("/repo/skills/demo/evals/50%--done", "claude"),
    "demo--~v2~50%25%2D%2Ddone",
  );
  assert.equal(runNameFor("/repo/skills/demo/evals/50%done", "claude"), "demo--50%done");
});

test("run names are unique across separator and harness boundaries", () => {
  const parts = [
    "a",
    "-a",
    "a-",
    "-a-",
    "a--",
    "--a",
    "a---",
    "---a",
    "a-b",
    "a--b",
    "~v2~a",
    "a%2D",
    "control",
    "a--control",
  ];

  const names = new Map<string, string>();

  for (const skill of parts) {
    for (const scenario of parts) {
      for (const harness of ["claude", "codex", "grok"] as const) {
        const identity = `${skill}/${scenario}/${harness}`;

        for (const control of [false, true]) {
          const id = `${identity}${control ? "/control" : ""}`;
          const name = runNameFor(`/repo/skills/${skill}/evals/${scenario}`, harness, control);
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

function writeResult(
  dir: string,
  name: string,
  score: number,
  success: boolean,
  sha?: string,
  judge: unknown = "anthropic:messages:judge-model",
): void {
  const result = {
    results: {
      results: [
        graded(score, success, {
          latencyMs: 1200,
          tokenUsage: { total: 100, assertions: { total: 40 } },
        }),
      ],
    },
    config: {
      providers: [{ config: { model: "agent-model" } }],
      defaultTest: { options: { provider: judge } },
    },
  };

  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(result));

  if (sha !== undefined) {
    fs.writeFileSync(path.join(dir, `${name}.meta.json`), JSON.stringify({ skills_tree_sha: sha }));
  }
}

test("reduceResults restores escaped scenario identities", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-identity-"));

  try {
    const claude = runNameFor("/repo/skills/demo/evals/basic--grok", "claude");
    const grok = runNameFor("/repo/skills/demo/evals/basic", "grok");
    writeResult(dir, claude, 0.8, true);
    writeResult(dir, grok, 0.9, true);
    writeResult(dir, runNameFor("/repo/skills/demo/evals/50%--done", "claude"), 0.7, true);

    const identities = reduceResults(dir, false).entries.map(({ scenario, harness }) => ({
      scenario,
      harness,
    }));

    assert.deepEqual(identities, [
      { scenario: "basic", harness: "grok" },
      { scenario: "50%--done", harness: "claude" },
      { scenario: "basic--grok", harness: "claude" },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reduceResults preserves a legacy name that starts with the encoding marker", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-legacy-name-"));

  try {
    writeResult(dir, "demo--~v2~foo", 0.8, true);
    writeResult(dir, "demo--foo", 0.9, true);
    assert.deepEqual(
      reduceResults(dir, false).entries.map(({ scenario }) => scenario),
      ["foo", "~v2~foo"],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reduceResults preserves a legacy skill beginning with the hash marker", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-legacy-hash-name-"));

  try {
    writeResult(dir, "~v3~foo--bar", 0.8, true, "sha1");
    const [entry] = reduceResults(dir, false).entries;
    assert.deepEqual([entry.skill, entry.scenario, entry.harness], ["~v3~foo", "bar", "claude"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("long escaped run names remain within filename limits and retain identity", () => {
  const scenario = "--".repeat(43);
  const name = runNameFor(`/repo/skills/demo/evals/${scenario}`, "grok");
  assert.ok(Buffer.byteLength(`${name}.json.attempt`) <= 255);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-long-name-"));

  try {
    writeResult(dir, name, 0.9, true);
    fs.writeFileSync(
      path.join(dir, `${name}.meta.json`),
      JSON.stringify({ skills_tree_sha: "sha1", skill: "demo", scenario, harness: "grok" }),
    );
    const [entry] = reduceResults(dir, false).entries;
    assert.deepEqual([entry.skill, entry.scenario, entry.harness], ["demo", scenario, "grok"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reduceResults: valid, malformed, and unattested results", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-test-"));
  writeResult(dir, "skillx--scen-a", 0.9, true, "sha1");
  writeResult(dir, "skillx--scen-b--codex", 0.4, false);
  writeResult(dir, "skillx--scen-c--codex", 0.8, true, "sha1");
  writeResult(dir, "skillx--scen-d", 0.9, true, "sha1", "openai:chat:gpt-5.6-sol");
  writeResult(dir, "skillx--scen-e", 0.9, true, "sha1", {
    id: "openai:chat:gpt-5.6-sol",
    config: { reasoning_effort: "high" },
  });
  fs.writeFileSync(path.join(dir, "broken.json"), "{not json");
  fs.writeFileSync(path.join(dir, "not-a-result.json"), JSON.stringify({ foo: 1 }));

  assert.throws(() => reduceResults(dir, false), /multiple skills-tree revisions/);

  const mixed = reduceResults(dir, true);
  assert.equal(mixed.treeSha, "mixed");
  assert.deepEqual(mixed.skipped.sort(), ["broken.json", "not-a-result.json"]);
  assert.equal(mixed.entries.length, 5);

  const a = mixed.entries.find((e) => e.scenario === "scen-a");
  assert.deepEqual(a, {
    skill: "skillx",
    scenario: "scen-a",
    harness: "claude",
    variant: "skill",
    skills_tree_sha: "sha1",
    trials: 1,
    pass: true,
    pass_rate: 1,
    passes: 1,
    score: 0.9,
    score_min: 0.9,
    score_spread: 0,
    skill_used: 1,
    skill_used_rate: 1,
    noisy: false,
    agent_model: "agent-model",
    agent_effort: null,
    judge_model: "judge-model",
    judge_effort: null,
    agent_access: "offline",
    isolated: false,
    latency_ms: 1200,
    tokens: 140,
  });
  const b = mixed.entries.find((e) => e.scenario === "scen-b");
  assert.equal(b?.harness, "codex");
  assert.equal(b?.skills_tree_sha, "unattested");
  const c = mixed.entries.find((e) => e.scenario === "scen-c");
  assert.equal(c?.harness, "codex");
  assert.equal(c?.skill, "skillx");
  const d = mixed.entries.find((x) => x.scenario === "scen-d");
  assert.equal(d?.judge_model, "openai:chat:gpt-5.6-sol", "provider-qualified judge is verbatim");
  const e = mixed.entries.find((x) => x.scenario === "scen-e");
  assert.equal(e?.judge_model, "openai:chat:gpt-5.6-sol", "wrapped judge falls back to its id");

  fs.writeFileSync(
    path.join(dir, "skillx--scen-b--codex.meta.json"),
    JSON.stringify({ skills_tree_sha: "sha1" }),
  );
  const uniform = reduceResults(dir, false);
  assert.equal(uniform.treeSha, "sha1");
  assert.equal(uniform.entries.length, 5);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("retired Cursor results cannot become Claude scores or hide a skipped rerun", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-retired-result-"));

  try {
    const dirs = stateDirs(root);
    fs.mkdirSync(dirs.results, { recursive: true });
    fs.mkdirSync(dirs.scorecards, { recursive: true });
    writeResult(dirs.results, "skillx--scen--cursor", 0.8, true, "sha1");
    const reduced = reduceResults(dirs.results, false);
    assert.deepEqual(reduced.entries, []);
    assert.deepEqual(reduced.skipped, ["skillx--scen--cursor.json"]);

    const scorecard = path.join(dirs.scorecards, `${new Date().toISOString().slice(0, 10)}.json`);
    fs.writeFileSync(
      scorecard,
      JSON.stringify({ scenarios: [{ ...entry("skillx", "scen", 0.8), harness: "cursor" }] }),
    );
    const summarized = runCli(["summarize", "--root", root]);
    assert.equal(summarized.rc, 1);
    assert.match(summarized.stderr, /skipped rerun.*refusing to carry/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a fresh graded result supersedes a legacy attempt for the same scenario", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-legacy-attempt-"));

  try {
    const dirs = stateDirs(root);
    fs.mkdirSync(dirs.results, { recursive: true });
    fs.mkdirSync(dirs.scorecards, { recursive: true });
    const name = runNameFor("/repo/skills/demo/evals/-basic", "claude");
    const oldAttempt = path.join(dirs.results, "demo---basic.json.attempt");
    fs.writeFileSync(oldAttempt, "{}\n");
    fs.utimesSync(oldAttempt, new Date(0), new Date(0));
    writeResult(dirs.results, name, 0.9, true, "sha1");
    const scorecard = path.join(dirs.scorecards, `${new Date().toISOString().slice(0, 10)}.json`);
    fs.writeFileSync(scorecard, JSON.stringify({ scenarios: [entry("demo", "-basic", 0.8)] }));
    const summary = runCli(["summarize", "--root", root]);
    assert.equal(summary.rc, 0, summary.stderr);
    const updated = JSON.parse(fs.readFileSync(scorecard, "utf8"));
    assert.equal(updated.scenarios[0].score, 0.9);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a newer failed attempt cannot be hidden by an older graded result", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-new-attempt-"));

  try {
    const dirs = stateDirs(root);
    fs.mkdirSync(dirs.results, { recursive: true });
    fs.mkdirSync(dirs.scorecards, { recursive: true });
    const oldResult = path.join(dirs.results, "demo---basic.json");
    writeResult(dirs.results, "demo---basic", 0.8, true, "sha1");
    fs.utimesSync(oldResult, new Date(0), new Date(0));
    const name = runNameFor("/repo/skills/demo/evals/-basic", "claude");
    fs.writeFileSync(
      path.join(dirs.results, `${name}.json.attempt`),
      JSON.stringify({ skill: "demo", scenario: "-basic", harness: "claude" }),
    );
    const scorecard = path.join(dirs.scorecards, `${new Date().toISOString().slice(0, 10)}.json`);
    fs.writeFileSync(scorecard, JSON.stringify({ scenarios: [entry("demo", "-basic", 0.8)] }));
    const summary = runCli(["summarize", "--root", root]);
    assert.equal(summary.rc, 1);
    assert.match(summary.stderr, /skipped rerun/);
    assert.equal(JSON.parse(fs.readFileSync(scorecard, "utf8")).scenarios[0].score, 0.8);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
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
    }

    const reduced = reduceResults(dir, false);
    assert.deepEqual(reduced.skipped, [
      "demo--no-stats.json",
      "demo--stats-only.json",
      "demo--transport.json",
    ]);
    assert.equal(reduced.treeSha, "unattested");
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
    }

    fs.writeFileSync(
      path.join(dir, "demo--graded.json"),
      JSON.stringify({
        results: { results: [graded(0.9, true)], stats: null },
      }),
    );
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
    assert.equal(reduced.treeSha, "unattested");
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

test("parsePositiveInt validates values", () => {
  assert.equal(parsePositiveInt("--max-turns", "80"), 80);

  for (const raw of ["abc", "-3", "0", "Infinity", "2.5"]) {
    assert.throws(() => parsePositiveInt("--trials", raw), /--trials must be a positive integer/);
  }
});

test("run and sweep reject --max-turns for harnesses without a turn limit", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-turn-limit-"));

  try {
    for (const command of ["run", "sweep"]) {
      const args = [command];

      if (command === "run") {
        args.push("missing-scenario");
      }

      const result = runCli([...args, "--root", root, "--harness", "codex", "--max-turns", "2"]);
      assert.equal(result.rc, 1, result.stderr);
      assert.match(result.stderr, /--max-turns is only supported with --harness claude/);
    }

    assert.equal(fs.existsSync(path.join(root, ".agent-plugin-stuff")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("removed harnesses fail before an eval starts", () => {
  for (const harness of ["cursor", "opencode"]) {
    const result = runCli(["run", "missing-scenario", "--harness", harness]);
    assert.equal(result.rc, 1);
    assert.match(result.stderr, /--harness must be claude, codex, or grok/);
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
          error: "Error calling Claude Agent SDK: package could not be resolved",
        },
      ],
      stats: { successes: 0, failures: 0, errors: 1 },
    },
  };

  assert.match(errorOf(classifyResult(errored)), /could not be resolved/);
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
    harness: "claude",
    variant: "skill",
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
    agent_model: "agent-model",
    agent_effort: null,
    judge_model: "judge-model",
    judge_effort: null,
    agent_access: "offline",
    isolated: false,
    latency_ms: 1000,
    tokens: 100,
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

test("mergeScorecard: harness is part of the identity, empty cases are stable", () => {
  const claude = entry("a", "one", 0.5);
  const codex: ScorecardEntry = { ...claude, harness: "codex", score: 0.6 };
  const merged = mergeScorecard([claude], [codex]);
  assert.equal(merged.entries.length, 2, "the same scenario on two harnesses are two rows");
  assert.equal(merged.carried, 1);

  assert.deepEqual(mergeScorecard([], []).entries, []);
  assert.equal(mergeScorecard([], [claude]).carried, 0);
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
  "error-json-legacy",
] as const) {
  test(`run: ${mode} rerun cannot refresh an old scorecard`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-run-"));

    try {
      fs.cpSync(path.join(fixtures, "clean", "skills"), path.join(root, "skills"), {
        recursive: true,
      });
      fs.renameSync(
        path.join(root, "skills", "demo", "evals", "basic"),
        path.join(root, "skills", "demo", "evals", "basic.attempt"),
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
      const resultPath = path.join(dirs.results, "demo--basic.attempt.json");
      const meta = path.join(dirs.results, "demo--basic.attempt.meta.json");
      writeResult(dirs.results, "demo--basic.attempt", 0.9, true, "sha1");
      const fake = path.join(root, "fake.mjs");
      const preload = path.join(root, "preload.mjs");
      fs.writeFileSync(
        preload,
        `import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const spawn = cp.spawnSync;
cp.spawnSync = (command, args, options) => spawn(command, [${JSON.stringify(fake)}, ...args.slice(1)], options);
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
if (mode.startsWith("error-json")) fs.writeFileSync(out, JSON.stringify({results:{results:[{error:"transport failure"}],stats:{successes:0,failures:0,errors:1}}}));
if (mode === "nonzero-scored" || mode === "success") fs.writeFileSync(out, JSON.stringify({ results: { results: [${JSON.stringify(graded(0.95, true))}] } }));
process.exit(mode.startsWith("nonzero") ? 1 : 0);
`,
        );

      const invoke = (args: Array<string>) =>
        spawnSync(process.execPath, ["--import", preload, cli, ...args, "--root", root], {
          encoding: "utf8",
        });

      setChild(mode);
      const failed = invoke(["run", path.join(root, "skills", "demo", "evals", "basic.attempt")]);
      assert.equal(failed.status, 2, failed.stderr);
      assert.match(failed.stderr, /ERROR demo--basic.attempt/);
      assert.equal(fs.existsSync(meta), false);

      if (mode === "error-json-legacy") {
        fs.rmSync(`${resultPath}.attempt`);
      }

      const summary = runCli(["summarize", "--root", root]);
      assert.equal(summary.rc, 1, summary.stdout);
      assert.match(summary.stderr, /skipped rerun/);

      for (const out of paths) {
        assert.equal(fs.readFileSync(out, "utf8"), original);
      }

      if (mode === "empty" || mode === "nonzero-empty" || mode.startsWith("error-json")) {
        assert.equal(fs.existsSync(resultPath), mode.startsWith("error-json"));
        const retry = invoke(["sweep"]);
        assert.equal(retry.status, 2, retry.stderr);
        assert.match(retry.stdout, /ERROR demo--basic.attempt/);
        assert.doesNotMatch(retry.stdout, /SKIP/);
      }

      setChild("success");
      const passed = invoke(["run", path.join(root, "skills", "demo", "evals", "basic.attempt")]);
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

for (const harness of ["claude", "codex", "grok"] as const) {
  test(`summarize: refuses to carry a skipped ${harness} rerun`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-summary-"));

    try {
      const dirs = stateDirs(root);
      fs.mkdirSync(dirs.results, { recursive: true });
      fs.mkdirSync(dirs.scorecards, { recursive: true });

      const original = JSON.stringify({
        ran_at: "2026-01-01T00:00:00.000Z",
        skills_tree_sha: "sha1",
        scenarios: [{ ...entry("a", "one", 0.9), harness }, entry("b", "two", 0.8)],
      });

      const paths = seedScorecards(dirs.scorecards, original);
      const suffix = harness === "claude" ? "" : `--${harness}`;
      fs.writeFileSync(
        path.join(dirs.results, `a--one${suffix}.json`),
        JSON.stringify({
          results: {
            results: [{ score: 0, success: false, error: "transport failed" }],
            stats: { successes: 0, failures: 0, errors: 1 },
          },
        }),
      );
      const result = runCli(["summarize", "--root", root, "--allow-mixed"]);
      assert.equal(result.rc, 1);
      assert.match(result.stderr, /skipped rerun.*refusing to carry/);

      for (const out of paths) {
        assert.equal(fs.readFileSync(out, "utf8"), original);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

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
      writeResult(dirs.results, "a--one", 0.95, true, "new");

      if (mode === "replace") {
        writeResult(dirs.results, "b--two", 0.8, true, "new");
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
          ].map((e, i) =>
            i === 0 || mode === "replace" ? { ...e, latency_ms: 1200, tokens: 140 } : e,
          ),
        );
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test("generateRun: the scratch dir can resolve the agent SDK", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-scratch-"));

  const { name, configPath } = generateRun(
    path.join(fixtures, "clean", "skills", "demo", "evals", "basic"),
    { harness: "claude", judgeModel: "claude-opus-5" },
    {
      scratchDir: path.join(dir, "scratch"),
      transformPath: path.join(here, "..", "src", "transform.ts"),
      grokProviderPath: path.join(here, "..", "src", "grok-provider.ts"),
      skillEvidencePath: path.join(here, "..", "src", "skill-evidence.ts"),
    },
  );

  assert.equal(name, "demo--basic");

  const runDir = path.dirname(configPath);
  const require = createRequire(path.join(runDir, "resolver.js"));
  assert.ok(
    require.resolve("@anthropic-ai/claude-agent-sdk"),
    "agent SDK must resolve from the scratch dir",
  );
  assert.ok(fs.lstatSync(path.join(runDir, "node_modules")).isSymbolicLink());
  assert.ok(
    fs.existsSync(path.join(runDir, "node_modules", "@openai", "codex-sdk", "package.json")),
  );

  assert.equal(fs.existsSync(path.join(runDir, "trial-1", "workdir", "node_modules")), false);

  const manifest = JSON.parse(
    fs.readFileSync(path.join(runDir, "trial-1", "manifest.json"), "utf8"),
  );

  assert.deepEqual(
    Object.keys(manifest).filter((k) => k.includes("node_modules")),
    [],
  );
  assert.ok(
    Object.keys(manifest).includes("note.md"),
    "embedded input files are still materialized",
  );

  fs.rmSync(dir, { recursive: true, force: true });
});

test("generateRun: Grok installs the skill and uses its CLI provider", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-grok-"));

  try {
    const grokProviderPath = path.join(here, "..", "src", "grok-provider.ts");

    const { name, configPath } = generateRun(
      path.join(fixtures, "clean", "skills", "demo", "evals", "basic"),
      { harness: "grok", judgeModel: "claude-opus-5" },
      {
        scratchDir: path.join(dir, "scratch"),
        transformPath: path.join(here, "..", "src", "transform.ts"),
        grokProviderPath,
        skillEvidencePath: path.join(here, "..", "src", "skill-evidence.ts"),
      },
    );

    assert.equal(name, "demo--basic--grok");
    const workdir = path.join(path.dirname(configPath), "trial-1", "workdir");
    assert.ok(fs.existsSync(path.join(workdir, ".grok", "skills", "demo", "SKILL.md")));
    assert.equal(fs.existsSync(path.join(workdir, ".grok", "skills", "demo", "evals")), false);
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.deepEqual(config.providers, [
      {
        id: `file://${grokProviderPath}`,
        config: { working_dir: workdir, skill: "demo" },
        label: "trial-1",
      },
    ]);
    assert.deepEqual(config.tests[0].assert[1], {
      type: "javascript",
      value: `file://${path.join(here, "..", "src", "skill-evidence.ts")}`,
      metric: "skill-used",
      config: { skill: "demo", required: true },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("generateRun: a provider-qualified judge passes through, wrapped only for effort", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-scratch-"));

  const paths = {
    scratchDir: path.join(dir, "scratch"),
    transformPath: path.join(here, "..", "src", "transform.ts"),
    grokProviderPath: path.join(here, "..", "src", "grok-provider.ts"),
    skillEvidencePath: path.join(here, "..", "src", "skill-evidence.ts"),
  };

  const scenario = path.join(fixtures, "clean", "skills", "demo", "evals", "basic");

  const plain = generateRun(
    scenario,
    { harness: "claude", judgeModel: "openai:chat:gpt-5.6-sol" },
    paths,
  );

  const plainConfig = JSON.parse(fs.readFileSync(plain.configPath, "utf8"));
  assert.equal(plainConfig.defaultTest.options.provider, "openai:chat:gpt-5.6-sol");

  const withEffort = generateRun(
    scenario,
    { harness: "claude", judgeModel: "openai:chat:gpt-5.6-sol", judgeEffort: "high" },
    paths,
  );

  const effortConfig = JSON.parse(fs.readFileSync(withEffort.configPath, "utf8"));
  assert.deepEqual(effortConfig.defaultTest.options.provider, {
    id: "openai:chat:gpt-5.6-sol",
    config: { reasoning_effort: "high" },
  });

  fs.rmSync(dir, { recursive: true, force: true });
});

test("cli: --judge-effort is validated against the judge's own levels", () => {
  const claudeLevel = runCli(["run", "some-dir", "--judge-effort", "minimal"]);
  assert.equal(claudeLevel.rc, 1);
  assert.match(
    claudeLevel.stderr,
    /--judge-effort for claude-opus-5 must be low, medium, high, xhigh, max, got minimal/,
  );

  const badEffort = runCli([
    "run",
    "some-dir",
    "--judge",
    "openai:chat:gpt-5.6-sol",
    "--judge-effort",
    "extreme",
  ]);

  assert.equal(badEffort.rc, 1);
  assert.match(badEffort.stderr, /must be minimal, low, medium, high, got extreme/);
});

test("sdkNodeModulesDir: points at a directory that really holds both SDKs", () => {
  const dir = sdkNodeModulesDir();
  assert.ok(dir !== undefined);
  assert.equal(path.basename(dir), "node_modules");
  assert.ok(fs.existsSync(path.join(dir, "@anthropic-ai", "claude-agent-sdk", "package.json")));
  assert.ok(fs.existsSync(path.join(dir, "@openai", "codex-sdk", "package.json")));
});

const evalOpts = (harness: "claude" | "codex" | "grok", judgeModel = "claude-opus-5") => ({
  harness,
  judgeModel,
});

test("requiredEvalPackages: per-harness peers, judge leg included", () => {
  assert.deepEqual(requiredEvalPackages(evalOpts("claude"), true), [
    "promptfoo",
    "@anthropic-ai/claude-agent-sdk",
  ]);
  assert.deepEqual(requiredEvalPackages(evalOpts("codex"), false), [
    "promptfoo",
    "@anthropic-ai/claude-agent-sdk",
    "@openai/codex-sdk",
  ]);
  assert.deepEqual(requiredEvalPackages(evalOpts("codex"), true), [
    "promptfoo",
    "@openai/codex-sdk",
  ]);
  assert.deepEqual(requiredEvalPackages(evalOpts("grok"), true), ["promptfoo"]);
});

test("resolvePackageDir: installed peers resolve, absent packages are undefined", () => {
  const dir = resolvePackageDir("promptfoo");
  assert.ok(dir !== undefined);
  assert.ok(fs.existsSync(path.join(dir, "package.json")));
  assert.equal(resolvePackageDir("@uinaf/no-such-package-ever"), undefined);
});

function runCli(args: Array<string>, cwd?: string): { rc: number; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });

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
  assert.match(r.stderr, /^skills\/wrongname\/evals\/leak\/task\.md: task names skill wrongname$/m);
  assert.match(
    r.stderr,
    /^skills\/wrongname\/evals\/\.dotted\/task\.md: task names skill wrongname$/m,
  );
  assert.match(r.stderr, /skill lint: 6 error\(s\) across 1 package\(s\)/);
  const findings = r.stderr.trim().split("\n").slice(0, -1);
  assert.equal(findings.length, 6);

  for (const line of findings) {
    assert.match(line, /^skills\/wrongname\/\S+: \S/);
  }
});

test("lint: a criteria.json that run would reject is a finding on that file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-criteria-"));

  try {
    fs.cpSync(path.join(fixtures, "clean"), dir, { recursive: true });
    const evals = path.join(dir, "skills", "demo", "evals");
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
        'install names "nope", not another model-invocable skill under the root',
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
      const prefix = `skills/demo/evals/${name}/criteria.json: `;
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

test("lint: with no root, the current directory is the root", () => {
  const r = runCli(["lint"], path.join(fixtures, "clean"));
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
