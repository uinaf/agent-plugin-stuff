#!/usr/bin/env node

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadContext, NO_CONTEXT } from "./context.ts";
import { lintSkills } from "./lint.ts";
import { assertModel, opencodeVersion } from "./opencode-provider.ts";
import type { Usage } from "./opencode-provider.ts";
import {
  behaviorDirs,
  generateRun,
  locate,
  PASS_THRESHOLD,
  resolvePackageDir,
  runNameFor,
  scenarioDirs,
  skipReason,
  variantFor,
} from "./scenario.ts";
import type { RunOptions, SkillUse, Variant } from "./scenario.ts";
import { get, isArray, isRecord, isStringArray, parseJson } from "./json.ts";
import { isIsolated } from "./sandbox.ts";

const here = import.meta.dirname;
const packageDir = path.resolve(here, "..");

const selfExt = path.extname(import.meta.filename);

function readPackageJson(file: string): Record<string, unknown> {
  const parsed = parseJson(fs.readFileSync(file, "utf8"));

  if (!isRecord(parsed)) {
    throw new Error(`${file} is not a JSON object`);
  }

  return parsed;
}

export function toolVersion(file = path.join(packageDir, "package.json")): string {
  const version = readPackageJson(file).version;

  if (typeof version !== "string") {
    throw new Error(`${file} has no version string`);
  }

  return version;
}

export function parsePositiveInt(flag: string, raw: string): number {
  const n = Number(raw);

  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${flag} must be a positive integer, got ${JSON.stringify(raw)}`);
  }

  return n;
}

const MODEL_REFERENCE = /^[^/\s#]+\/[^\s#]+(?:#[^\s#]+)?$/;

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

export function parseArgs(argv: Array<string>): {
  positional: Array<string>;
  flags: Map<string, string | true>;
} {
  const positional: Array<string> = [];
  const flags = new Map<string, string | true>();

  const takesValue = new Set([
    "--root",
    "--agent",
    "--judge",
    "--config",
    "--trials",
    "--invocation",
    "--context",
  ]);

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];

    if (!a.startsWith("--")) {
      positional.push(a);
    } else if (takesValue.has(a)) {
      const v = argv[++i];

      if (v === undefined || v.startsWith("--")) {
        throw new Error(`${a} needs a value`);
      }

      if (flags.has(a)) {
        throw new Error(`${a} may only be specified once`);
      }

      flags.set(a, v);
    } else if (a === "--all" || a === "--allow-mixed" || a === "--control") {
      flags.set(a, true);
    } else {
      throw new Error(`unknown flag: ${a}`);
    }
  }

  return { positional, flags };
}

function flagString(flags: Map<string, string | true>, flag: string): string | undefined {
  const value = flags.get(flag);

  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== "string") {
    throw new Error(`${flag} needs a value`);
  }

  return value;
}

export function resolveRoot(flags: Map<string, string | true>): string {
  return path.resolve(flagString(flags, "--root") ?? process.cwd());
}

export function resolveLintRoot(argv: Array<string>, command: string): string {
  const { positional, flags } = parseArgs(argv);
  const usage = `usage: ${command} [<root> | --root DIR]`;

  if (positional.length > 1) {
    throw new Error(usage);
  }

  if (positional.length === 0) {
    return resolveRoot(flags);
  }

  if (flags.has("--root")) {
    throw new Error(
      `pass the root once: ${positional[0]} or --root ${flags.get("--root")}, not both\n${usage}`,
    );
  }

  return path.resolve(positional[0]);
}

// SAFETY: scratch workdirs live outside the repo; inside it an agent under test could read the scenario's criteria.
export function stateDirs(
  root: string,
  uid: number | undefined = process.getuid?.(),
): { results: string; scratch: string; scorecards: string } {
  const base = path.join(root, ".agent-plugin-stuff");
  const id = createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 12);
  const owner = uid === undefined ? "" : `${uid}-`;

  return {
    results: path.join(base, "results"),
    scratch: path.join(fs.realpathSync(os.tmpdir()), `skillcheck-${owner}${id}`),
    scorecards: path.join(base, "scorecards"),
  };
}

function modelReference(flags: Map<string, string | true>, flag: string): string {
  const value = flags.get(flag);

  if (typeof value !== "string" || !MODEL_REFERENCE.test(value)) {
    throw new Error(
      `${flag} must be provider/model[#variant], got ${value === undefined ? "nothing" : JSON.stringify(value)}`,
    );
  }

  return value;
}

function installation(
  flags: Map<string, string | true>,
): Pick<RunOptions, "control" | "invocation" | "context"> {
  const control = flags.get("--control") === true;
  const value = flags.get("--invocation");
  const context = flags.get("--context");

  if (typeof context === "string") {
    if (control || value !== undefined) {
      throw new Error(
        "--context runs behavior scenarios, which test no skill, so it takes no --control or --invocation",
      );
    }

    return { context: loadContext(context) };
  }

  if (value === undefined) {
    return { control };
  }

  if (value !== "named" && value !== "auto") {
    throw new Error(`--invocation must be named or auto, got ${JSON.stringify(value)}`);
  }

  if (control) {
    throw new Error("--control installs no skill, so it takes no --invocation");
  }

  return { control, invocation: value };
}

export function runOptions(flags: Map<string, string | true>): RunOptions {
  const agent = modelReference(flags, "--agent");
  const judge = modelReference(flags, "--judge");
  const config = flags.get("--config") ?? process.env.SKILLCHECK_OPENCODE_CONFIG;

  if (typeof config !== "string" || config === "") {
    throw new Error("name an OpenCode provider config with --config or SKILLCHECK_OPENCODE_CONFIG");
  }

  return {
    agent,
    judge,
    config: path.resolve(config),
    ...installation(flags),
    trials: flags.has("--trials")
      ? parsePositiveInt("--trials", flagString(flags, "--trials") ?? "")
      : 1,
  };
}

export interface RunConfig {
  judge: string;
  trials: number;
  isolated: boolean;
}

export function runConfigOf(opts: RunOptions): RunConfig {
  return { judge: opts.judge, trials: opts.trials ?? 1, isolated: isIsolated() };
}

function describeConfig(c: RunConfig): string {
  return `judge ${c.judge}, trials ${c.trials}, ${c.isolated ? "isolated" : "host"}`;
}

export function assertUniformConfig(
  entries: Array<RunConfig & { agent: string }>,
  allowMixed: boolean,
): void {
  if (allowMixed) {
    return;
  }

  const byAgent = new Map<string, Set<string>>();

  for (const e of entries) {
    byAgent.set(e.agent, (byAgent.get(e.agent) ?? new Set()).add(describeConfig(e)));
  }

  for (const [agent, configs] of byAgent) {
    if (configs.size > 1) {
      throw new Error(
        `${agent} results span multiple run configurations (${[...configs].join("; ")}); rerun them to match or pass --allow-mixed`,
      );
    }
  }
}

function missing(lines: Array<string>): never {
  console.error(lines.join("\n"));
  process.exit(2);
}

export function supportsEvalCommand(version: string | undefined): version is string {
  if (version === undefined) {
    return false;
  }

  const major = Number(version.split(".", 1)[0]);

  return Number.isInteger(major) && major >= 2;
}

function preflight(opts: RunOptions): string {
  if (resolvePackageDir("promptfoo") === undefined) {
    const manifest = readPackageJson(path.join(packageDir, "package.json"));
    const range = get(get(manifest, "peerDependencies"), "promptfoo");

    if (typeof range !== "string") {
      throw new Error(`${path.join(packageDir, "package.json")} has no peerDependencies.promptfoo`);
    }

    missing([
      "missing eval package: promptfoo",
      "",
      "The eval engine is an optional peer so `skillcheck lint` installs stay",
      "small. Evals are operator-run; install it next to @uinaf/agent-plugin-stuff:",
      "",
      `  pnpm add -D "promptfoo@${range}"`,
    ]);
  }

  const version = opencodeVersion();

  if (!supportsEvalCommand(version)) {
    missing([
      `missing eval command: opencode 2 or later${version === undefined ? "" : `, found ${version}`}`,
      "",
      "Evals run OpenCode with a private HOME, so PATH must hold the binary itself,",
      "not a version-manager shim that needs your own HOME:",
      "",
      "  npm install --global @opencode/cli",
    ]);
  }

  assertModel("--agent", opts.config, opts.agent);

  if (opts.judge !== opts.agent) {
    assertModel("--judge", opts.config, opts.judge);
  }

  return version;
}

// SAFETY: never `npx promptfoo`; with the peer absent, npx would fetch an unpinned promptfoo from the registry.
function promptfooEntry(): string {
  const dir = resolvePackageDir("promptfoo");

  if (dir === undefined) {
    throw new Error("promptfoo is not installed");
  }

  const bin = readPackageJson(path.join(dir, "package.json")).bin;
  const rel = typeof bin === "string" ? bin : get(bin, "promptfoo");

  if (typeof rel !== "string") {
    throw new Error(`promptfoo at ${dir} declares no bin`);
  }

  return path.join(dir, rel);
}

interface RunOutcome {
  name: string;
  rc?: number;
  resultPath: string;
  stats?: Stats;
  error?: string;
}

export interface Trial {
  score: number;
  pass: boolean;
  skillUsed?: boolean;
  failedRequired?: Array<string>;
}

export type Verdict = { trials: Array<Trial> } | { error: string };

interface EvalStats {
  successes?: number;
  failures?: number;
  errors?: number;
}

function statsOf(value: unknown): EvalStats | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const successes = value.successes;
  const failures = value.failures;
  const errors = value.errors;

  if (
    (successes !== undefined && typeof successes !== "number") ||
    (failures !== undefined && typeof failures !== "number") ||
    (errors !== undefined && typeof errors !== "number")
  ) {
    return undefined;
  }

  return {
    ...(successes === undefined ? {} : { successes }),
    ...(failures === undefined ? {} : { failures }),
    ...(errors === undefined ? {} : { errors }),
  };
}

const GRADED_REASONS = new Set([0, 1]);

// SAFETY: an errored trial stays an ERROR (exit 2); scoring it 0 would masquerade as a judge's verdict.
const ERRORED_REASON = 2;

type Tested = "skill" | "behavior";

function resultRowsOf(raw: unknown): Array<unknown> | undefined {
  const rows = get(get(raw, "results"), "results");

  return isArray(rows) ? rows : undefined;
}

const metadataOf = (row: unknown): unknown => get(get(row, "response"), "metadata");

function numberAt(value: unknown, key: string): number | undefined {
  const field = get(value, key);

  return typeof field === "number" ? field : undefined;
}

export function classifyResult(
  raw: unknown,
  expectedTrials?: number,
  tested: Tested = "skill",
): Verdict {
  const rows = resultRowsOf(raw);

  if (rows === undefined || rows.length === 0) {
    return { error: "promptfoo output carried no result" };
  }

  if (expectedTrials !== undefined && rows.length !== expectedTrials) {
    return { error: `promptfoo returned ${rows.length} of ${expectedTrials} trials` };
  }

  const stats = rows.length === 1 ? statsOf(get(get(raw, "results"), "stats")) : undefined;
  const trials: Array<Trial> = [];

  for (const [i, row] of rows.entries()) {
    const verdict = classifyRow(row, stats, tested);

    if ("error" in verdict) {
      return { error: rows.length === 1 ? verdict.error : `trial ${i + 1}: ${verdict.error}` };
    }

    trials.push(verdict);
  }

  return { trials };
}

const componentsOf = (value: unknown): Array<unknown> => (isArray(value) ? value : []);

function findComponent(
  components: Array<unknown>,
  matches: (component: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
  for (const component of components) {
    if (isRecord(component) && matches(component)) {
      return component;
    }
  }

  return undefined;
}

const gradingComponents = (row: unknown): Array<unknown> =>
  componentsOf(get(get(row, "gradingResult"), "componentResults"));

const checklistOf = (row: unknown): Record<string, unknown> | undefined =>
  findComponent(
    gradingComponents(row),
    (c) => get(get(get(c, "metadata"), "assertionSet"), "type") === "assert-set",
  );

function requiredName(item: unknown): Array<string> {
  const name = get(get(get(item, "assertion"), "config"), "required");

  return typeof name === "string" ? [name] : [];
}

function classifyRow(
  raw: unknown,
  stats: EvalStats | undefined,
  tested: Tested,
): Trial | { error: string } {
  if (raw === undefined || raw === null) {
    return { error: "promptfoo output carried no result" };
  }

  const res: Record<string, unknown> = isRecord(raw) ? raw : {};
  const message = typeof res.error === "string" ? res.error.trim() : "";
  const failureReason = res.failureReason;

  if (failureReason === ERRORED_REASON) {
    return { error: message || "promptfoo reported an errored test" };
  }

  const graded =
    (typeof failureReason === "number" && GRADED_REASONS.has(failureReason)) ||
    (stats !== undefined &&
      (stats.errors ?? 0) === 0 &&
      ((stats.failures ?? 0) > 0 || (stats.successes ?? 0) > 0));

  if (message !== "" && !graded) {
    return { error: message };
  }

  if (
    !graded &&
    stats !== undefined &&
    (stats.errors ?? 0) > 0 &&
    (stats.successes ?? 0) === 0 &&
    (stats.failures ?? 0) === 0
  ) {
    return { error: "promptfoo reported an errored test with nothing graded" };
  }

  const score = res.score;
  const success = res.success;

  if (typeof score !== "number" || typeof success !== "boolean") {
    return { error: "promptfoo result carried no usable score" };
  }

  const checklist = checklistOf(res);

  const skillUsed = findComponent(
    gradingComponents(res),
    (c) =>
      get(get(c, "assertion"), "type") === "skill-used" ||
      get(get(c, "assertion"), "metric") === "skill-used",
  );

  const checklistScore = get(checklist, "score");
  const skillUsedScore = get(skillUsed, "score");

  if (
    typeof checklistScore !== "number" ||
    (tested === "skill" && typeof skillUsedScore !== "number")
  ) {
    const wanted = tested === "skill" ? "checklist or skill-used" : "checklist";

    return { error: `promptfoo result carried no ${wanted} verdict` };
  }

  const items = componentsOf(get(checklist, "componentResults"));

  const gradingError = findComponent(items, (c) => get(get(c, "metadata"), "graderError") === true);

  if (gradingError !== undefined) {
    const reason = typeof gradingError.reason === "string" ? gradingError.reason.trim() : "";

    return { error: `grading failed${reason ? `: ${reason.slice(0, 300)}` : ""}` };
  }

  const outOfRange = items.find((c) => {
    const score = Number(get(c, "score"));

    return !(score >= 0 && score <= 1);
  });

  if (outOfRange) {
    return {
      error: `grading failed: score ${String(get(outOfRange, "score"))} is not between 0 and 1`,
    };
  }

  const failedRequired = items.flatMap((c) =>
    Number(get(c, "score")) >= PASS_THRESHOLD ? [] : requiredName(c),
  );

  return {
    score: checklistScore,
    pass: success && failedRequired.length === 0,
    ...(tested === "skill" ? { skillUsed: Number(skillUsedScore) >= 1 } : {}),
    ...(failedRequired.length > 0 ? { failedRequired } : {}),
  };
}

export const NOISY_SPREAD = 0.2;

export interface GradeStats {
  trials: number;
  pass: boolean;
  passes: number;
  pass_rate: number;
  score: number;
  score_min: number;
  score_spread: number;
  required_failed: Record<string, number>;
  noisy: boolean;
}

export interface TrialStats extends GradeStats {
  skill_used: number;
  skill_used_rate: number;
}

type Stats = GradeStats & Partial<TrialStats>;

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

function countTrials(names: Array<Array<string>>): Record<string, number> {
  const counts = new Map<string, number>();

  for (const name of names.flatMap((trial) => [...new Set(trial)])) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }

  return Object.fromEntries(counts);
}

export function aggregateGrades(trials: Array<Trial>): GradeStats {
  if (trials.length === 0) {
    throw new Error("cannot aggregate zero trials");
  }

  const scores = trials.map((t) => t.score);
  const passes = trials.filter((t) => t.pass).length;
  const min = Math.min(...scores);
  const spread = Math.max(...scores) - min;
  const requiredFailed = countTrials(trials.map((t) => t.failedRequired ?? []));

  return {
    trials: trials.length,
    pass: passes === trials.length,
    passes,
    pass_rate: round4(passes / trials.length),
    score: round4(scores.reduce((a, b) => a + b, 0) / trials.length),
    score_min: round4(min),
    score_spread: round4(spread),
    required_failed: requiredFailed,
    noisy: (passes > 0 && passes < trials.length) || spread >= NOISY_SPREAD - 1e-9,
  };
}

export function aggregateTrials(trials: Array<Trial>): TrialStats {
  const skillUsed = trials.filter((t) => t.skillUsed).length;

  return {
    ...aggregateGrades(trials),
    skill_used: skillUsed,
    skill_used_rate: round4(skillUsed / trials.length),
  };
}

export function formatStats(s: Stats): string {
  const line = `score=${s.score.toFixed(4)}`;

  const required = Object.entries(s.required_failed).map(
    ([name, n]) =>
      `required ${JSON.stringify(name)} failed${s.trials === 1 ? "" : ` ${n}/${s.trials}`}`,
  );

  if (s.trials === 1) {
    return [line, ...required].join(" ");
  }

  return [
    line,
    `min=${s.score_min.toFixed(4)}`,
    `spread=${s.score_spread.toFixed(4)}`,
    `pass^${s.trials}=${s.pass ? "yes" : "no"}`,
    `passes=${s.passes}/${s.trials}`,
    ...(s.skill_used === undefined ? [] : [`skill-used=${s.skill_used}/${s.trials}`]),
    ...required,
    ...(s.noisy ? ["NOISY"] : []),
  ].join(" ");
}

let repositoryVariables: Array<string> | undefined;

function sourceGit(root: string, args: Array<string>): string {
  const env = { ...process.env };
  repositoryVariables ??= execFileSync("git", ["rev-parse", "--local-env-vars"], {
    cwd: root,
    encoding: "utf8",
  })
    .trim()
    .split(/\r?\n/);

  for (const key of repositoryVariables) {
    delete env[key];
  }

  return execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
}

function gitHead(root: string): string {
  return sourceGit(root, ["rev-parse", "HEAD"]);
}

const SOURCES: Record<Tested, Array<string>> = {
  skill: ["skills", "evals", "cli"],
  behavior: ["behaviors"],
};

function cleanRevision(root: string, tested: Tested): string | undefined {
  const changes = sourceGit(root, ["status", "--porcelain", "--", ...SOURCES[tested]]);

  return changes === "" ? gitHead(root) : undefined;
}

function metaPath(resultPath: string): string {
  return resultPath.replace(/\.json$/, ".meta.json");
}

function attemptPath(resultPath: string): string {
  return `${resultPath}.attempt`;
}

// SAFETY: refuse a symlinked or foreign-owned scratch root, so another user cannot redirect run-dir deletes.
export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  const uid = process.getuid?.();

  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) {
    throw new Error(`scratch dir ${dir} is not a directory owned by this user`);
  }

  if ((st.mode & 0o077) !== 0) {
    fs.chmodSync(dir, 0o700);
  }
}

function runScenario(
  scenarioDir: string,
  opts: RunOptions,
  root: string,
  opencode: string,
): RunOutcome {
  const place = locate(scenarioDir);
  const tested = "topic" in place ? "behavior" : "skill";
  const revision = cleanRevision(root, tested);
  const dirs = stateDirs(root);
  ensurePrivateDir(dirs.scratch);

  const variant = variantFor(scenarioDir, opts);
  const name = runNameFor(scenarioDir, opts.agent, variant);
  fs.mkdirSync(dirs.results, { recursive: true });
  const resultPath = path.join(dirs.results, `${name}.json`);

  const identity = {
    ...("topic" in place ? { topic: place.topic } : { skill: place.skill }),
    scenario: place.scenario,
    variant,
    agent: opts.agent,
  };

  fs.writeFileSync(attemptPath(resultPath), JSON.stringify(identity) + "\n");
  // SAFETY: never let a stale result masquerade as this run's outcome.
  fs.rmSync(resultPath, { force: true });
  fs.rmSync(metaPath(resultPath), { force: true });
  let run: ReturnType<typeof generateRun>;

  try {
    run = generateRun(path.resolve(scenarioDir), opts, {
      scratchDir: dirs.scratch,
      transformPath: path.join(here, `transform${selfExt}`),
      providerPath: path.join(here, `opencode-provider${selfExt}`),
      skillEvidencePath: path.join(here, `skill-evidence${selfExt}`),
      runCheckPath: path.join(here, `run-check${selfExt}`),
    });
  } catch (error) {
    return { name, resultPath, error: error instanceof Error ? error.message : String(error) };
  }

  const sha = gitHead(root);

  const r = spawnSync(
    process.execPath,
    [
      promptfooEntry(),
      "eval",
      "--no-cache",
      "--no-progress-bar",
      "-j",
      process.env.EVALS_CONCURRENCY ?? "4",
      "-c",
      run.configPath,
      "-o",
      resultPath,
    ],
    {
      cwd: packageDir,
      stdio: "inherit",
      env: { ...process.env, PROMPTFOO_FAILED_TEST_EXIT_CODE: "0" },
    },
  );

  const rc = r.status ?? 1;
  const outcome: RunOutcome = { name, rc, resultPath };

  if (rc !== 0) {
    return outcome;
  }

  let verdict: Verdict;

  try {
    const raw: unknown = JSON.parse(fs.readFileSync(resultPath, "utf8"));
    verdict = classifyResult(raw, opts.trials ?? 1, tested);
  } catch {
    verdict = { error: "promptfoo produced no parseable result file" };
  }

  if ("error" in verdict) {
    return { ...outcome, error: verdict.error };
  }

  outcome.stats =
    tested === "skill" ? aggregateTrials(verdict.trials) : aggregateGrades(verdict.trials);

  fs.writeFileSync(
    metaPath(resultPath),
    JSON.stringify(
      {
        skills_tree_sha: sha,
        clean_source: revision === sha && cleanRevision(root, tested) === sha,
        ...identity,
        ...("skill_use" in run ? { skill_use: run.skill_use } : { context_sha: opts.context?.sha }),
        ...runConfigOf(opts),
        aggregate: outcome.stats,
        ran_at: new Date().toISOString(),
        opencode_version: opencode,
        tool_version: toolVersion(),
      },
      null,
      2,
    ) + "\n",
  );
  fs.rmSync(attemptPath(resultPath), { force: true });

  return outcome;
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function hasSkillsTree(root: string): boolean {
  const cli = path.join(root, "cli");

  return (
    fs.existsSync(path.join(root, "skills")) ||
    (fs.existsSync(cli) &&
      fs.readdirSync(cli).some((d) => fs.existsSync(path.join(cli, d, "skills"))))
  );
}

type Place = { scenario: string } & ({ skill: string } | { topic: string });

const placeKey = (e: Place): string => `${"topic" in e ? e.topic : e.skill}\0${e.scenario}`;

export function liveScenarios(root: string, tested: Tested = "skill"): Set<string> | undefined {
  const hasTree =
    hasSkillsTree(root) || (tested === "behavior" && fs.existsSync(path.join(root, "behaviors")));

  return hasTree
    ? new Set(discoverScenarios(root, tested).map((dir) => placeKey(locate(dir))))
    : undefined;
}

function liveTest(root: string): (e: Place) => boolean {
  const skills = liveScenarios(root);
  const behaviors = liveScenarios(root, "behavior");

  return (e) => ("topic" in e ? behaviors : skills)?.has(placeKey(e)) !== false;
}

function discoverScenarios(root: string, tested: Tested): Array<string> {
  return (tested === "skill" ? scenarioDirs(root) : behaviorDirs(root)).filter((dir) =>
    ["task.md", "criteria.json"].every((file) => fs.existsSync(path.join(dir, file))),
  );
}

const RUN_FLAGS =
  "--agent PROVIDER/MODEL[#VARIANT] --judge PROVIDER/MODEL[#VARIANT] [--config FILE] [--root DIR] [--trials K] [--control | --invocation named|auto | --context DIR|none]";

function warnHostRun(): void {
  if (isIsolated()) {
    return;
  }

  console.error(
    "warning: host run; the agent can read and change this machine's files by absolute path, so scores are not isolated. Run in the isolated image: docs/usage.md#isolated-runs",
  );
}

function skipOf(scenarioDir: string, variant: string): string | undefined {
  try {
    return skipReason(scenarioDir, variant);
  } catch {
    return undefined;
  }
}

const describeError = (o: RunOutcome): string =>
  `${o.error ?? "no usable result"}${o.rc === undefined ? "" : ` (promptfoo rc=${o.rc})`}`;

function cmdRun(argv: Array<string>): void {
  const { positional, flags } = parseArgs(argv);

  if (positional.length !== 1) {
    fail(`usage: skillcheck run <scenario-dir> ${RUN_FLAGS}`);
  }

  const opts = runOptions(flags);
  const opencode = preflight(opts);
  const variant = variantFor(positional[0], opts);
  const skip = skipOf(positional[0], variant);

  if (skip !== undefined) {
    console.error(`SKIP ${runNameFor(positional[0], opts.agent, variant)}: ${skip}`);
    process.exit(2);
  }

  warnHostRun();
  const o = runScenario(positional[0], opts, resolveRoot(flags), opencode);

  if (o.stats === undefined) {
    console.error(`ERROR ${o.name}: ${describeError(o)}`);
    process.exit(2);
  }

  console.log(
    `${o.stats.pass ? "PASS" : "FAIL"} ${o.name} ${formatStats(o.stats)} (results: ${o.resultPath})`,
  );
  process.exit(o.stats.pass ? 0 : 1);
}

function cmdSweep(argv: Array<string>): void {
  const { positional, flags } = parseArgs(argv);

  if (positional.length > 0) {
    fail(`usage: skillcheck sweep ${RUN_FLAGS} [--all]`);
  }

  const root = resolveRoot(flags);
  const opts = runOptions(flags);
  const opencode = preflight(opts);
  warnHostRun();
  const all = flags.get("--all") === true;
  const resultsDir = stateDirs(root).results;
  const wanted = describeConfig(runConfigOf(opts));
  const tested = opts.context === undefined ? "skill" : "behavior";

  let passed = 0,
    failed = 0,
    errored = 0,
    reused = 0,
    skipped = 0;

  for (const dir of discoverScenarios(root, tested)) {
    const variant = variantFor(dir, opts);
    const name = runNameFor(dir, opts.agent, variant);
    const skip = skipOf(dir, variant);

    if (skip !== undefined) {
      skipped++;
      console.log(`SKIP  ${name} (${skip})`);
      continue;
    }

    const resultPath = path.join(resultsDir, `${name}.json`);

    if (!all && fs.existsSync(resultPath) && !fs.existsSync(attemptPath(resultPath))) {
      const meta = readMeta(metaPath(resultPath));

      const verdict: Verdict =
        meta === undefined
          ? { error: "no run metadata" }
          : classifyResult(readJson(resultPath), meta.trials, tested);

      const sameSource =
        meta?.clean_source === true &&
        meta.skills_tree_sha === cleanRevision(root, tested) &&
        ("topic" in meta ? meta.context_sha : undefined) === opts.context?.sha;

      const used = meta === undefined ? "" : describeConfig(meta);

      if ("trials" in verdict && sameSource && used === wanted) {
        const stats = aggregateGrades(verdict.trials);

        if (stats.pass) {
          passed++;
        } else {
          failed++;
        }

        reused++;
        console.log(`SKIP  ${name} (cached ${stats.pass ? "PASS" : "FAIL"}; use --all to rerun)`);
        continue;
      }

      if ("trials" in verdict) {
        console.log(
          `RERUN ${name} (results used ${used})${sameSource ? "" : " — source changed or unverified"}`,
        );
      }
    }

    const o = runScenario(dir, opts, root, opencode);

    if (o.stats === undefined) {
      errored++;
      console.log(`ERROR ${o.name} ${describeError(o)}`);
    } else if (o.stats.pass) {
      passed++;
      console.log(`PASS  ${o.name} ${formatStats(o.stats)}`);
    } else {
      failed++;
      console.log(`FAIL  ${o.name} ${formatStats(o.stats)}`);
    }
  }

  console.log(
    `\nsweep: ${passed} passed, ${failed} failed, ${errored} errored (${reused} reused), ${skipped} skipped`,
  );
  process.exit(errored > 0 ? 2 : failed > 0 ? 1 : 0);
}

const VARIANTS: ReadonlyArray<Variant> = ["control", "named", "auto"];

const SKILL_USES: ReadonlyArray<SkillUse> = ["required", "optional", "forbidden"];

const isVariant = (value: unknown): value is Variant =>
  VARIANTS.some((variant) => variant === value);

const isSkillUse = (value: unknown): value is SkillUse => SKILL_USES.some((use) => use === value);

interface SkillIdentity {
  skill: string;
  scenario: string;
  agent: string;
  variant: Variant;
}

interface BehaviorIdentity {
  topic: string;
  scenario: string;
  agent: string;
  variant: string;
}

type Identity = SkillIdentity | BehaviorIdentity;

interface Source {
  skills_tree_sha: string;
  opencode_version: string;
}

interface SkillSource extends Source {
  skill_use: SkillUse;
}

interface BehaviorSource extends Source {
  context_sha: string;
}

type Meta = RunConfig & { clean_source: boolean } & (
    | (SkillIdentity & SkillSource)
    | (BehaviorIdentity & BehaviorSource)
  );

export interface ScorecardEntry
  extends SkillIdentity, SkillSource, TrialStats, RunConfig, Measures {}

export interface BehaviorEntry
  extends BehaviorIdentity, BehaviorSource, GradeStats, RunConfig, Measures {
  required: Array<string>;
}

interface Measures {
  latency_ms: number;
  steps: number;
  tool_calls: number;
  skills_loaded: Record<string, number>;
  left_running: number;
  tokens: Omit<Usage, "steps">;
  judge_tokens: number;
  cost: number;
}

function isSkillIdentity(value: unknown): value is SkillIdentity {
  return (
    isRecord(value) &&
    typeof value.skill === "string" &&
    typeof value.scenario === "string" &&
    typeof value.agent === "string" &&
    isVariant(value.variant)
  );
}

function isBehaviorIdentity(value: unknown): value is BehaviorIdentity {
  return (
    isRecord(value) &&
    typeof value.topic === "string" &&
    typeof value.scenario === "string" &&
    typeof value.agent === "string" &&
    typeof value.variant === "string"
  );
}

const isIdentity = (value: unknown): value is Identity =>
  isSkillIdentity(value) || isBehaviorIdentity(value);

function readMeta(file: string): Meta | undefined {
  const value = readJson(file);

  if (
    !isRecord(value) ||
    typeof value.judge !== "string" ||
    typeof value.trials !== "number" ||
    typeof value.isolated !== "boolean" ||
    typeof value.skills_tree_sha !== "string" ||
    typeof value.opencode_version !== "string"
  ) {
    return undefined;
  }

  const clean_source = value.clean_source === true;

  if (isSkillIdentity(value) && isSkillUse(value.skill_use)) {
    return {
      judge: value.judge,
      trials: value.trials,
      isolated: value.isolated,
      skills_tree_sha: value.skills_tree_sha,
      opencode_version: value.opencode_version,
      clean_source,
      skill: value.skill,
      scenario: value.scenario,
      agent: value.agent,
      variant: value.variant,
      skill_use: value.skill_use,
    };
  }

  if (isBehaviorIdentity(value) && typeof value.context_sha === "string") {
    return {
      judge: value.judge,
      trials: value.trials,
      isolated: value.isolated,
      skills_tree_sha: value.skills_tree_sha,
      opencode_version: value.opencode_version,
      clean_source,
      topic: value.topic,
      scenario: value.scenario,
      agent: value.agent,
      variant: value.variant,
      context_sha: value.context_sha,
    };
  }

  return undefined;
}

export function reduceResults(
  dir: string,
  allowMixed: boolean,
  isLive: (e: Identity) => boolean = () => true,
): {
  treeSha: string;
  entries: Array<ScorecardEntry>;
  behaviors: Array<BehaviorEntry>;
  skipped: Array<string>;
  skippedKeys: Set<string>;
  retired: Set<string>;
} {
  const entries: Array<ScorecardEntry> = [];
  const behaviors: Array<BehaviorEntry> = [];
  const skipped: Array<string> = [];
  const skippedKeys = new Set<string>();
  const retired = new Set<string>();
  const files = fs.readdirSync(dir);

  const incomplete = new Set(
    files.filter((f) => f.endsWith(".json.attempt")).map((f) => f.replace(/\.attempt$/, "")),
  );

  const results = files.filter((f) => f.endsWith(".json") && !f.endsWith(".meta.json"));

  for (const f of [...new Set([...results, ...incomplete])].sort()) {
    const resultPath = path.join(dir, f);
    const meta = readMeta(metaPath(resultPath));
    const attempted = readJson(attemptPath(resultPath));
    const identity = meta ?? (isIdentity(attempted) ? attempted : undefined);

    if (identity !== undefined && !isLive(identity)) {
      retired.add(entryKey(identity));
      continue;
    }

    const raw = readJson(resultPath);

    const verdict: Verdict = incomplete.has(f)
      ? { error: "attempt did not complete with a graded result" }
      : meta === undefined
        ? { error: "no run metadata" }
        : classifyResult(raw, meta.trials, "topic" in meta ? "behavior" : "skill");

    if (meta === undefined || "error" in verdict) {
      console.error(`skipping ${f}: ${"error" in verdict ? verdict.error : "no run metadata"}`);
      skipped.push(f);

      if (identity !== undefined) {
        skippedKeys.add(entryKey(identity));
      }

      continue;
    }

    const rows: Array<unknown> = resultRowsOf(raw) ?? [];

    const mean = (of: (row: unknown) => number | undefined) =>
      rows.reduce((total: number, row: unknown) => total + (of(row) ?? 0), 0) / rows.length;

    const usage = (key: keyof Usage) =>
      Math.round(mean((r) => numberAt(get(metadataOf(r), "usage"), key)));

    const run: RunConfig & Source & Measures = {
      skills_tree_sha: meta.skills_tree_sha,
      trials: meta.trials,
      judge: meta.judge,
      isolated: meta.isolated,
      opencode_version: meta.opencode_version,
      latency_ms: Math.round(mean((r) => numberAt(r, "latencyMs"))),
      steps: round4(mean((r) => numberAt(get(metadataOf(r), "usage"), "steps"))),
      tool_calls: round4(
        mean((r) => {
          const toolCalls = get(metadataOf(r), "toolCalls");

          return isArray(toolCalls) ? toolCalls.length : undefined;
        }),
      ),
      skills_loaded: countTrials(
        rows.map((row) => {
          const skills = get(metadataOf(row), "skills");

          return isArray(skills)
            ? skills.filter((skill): skill is string => typeof skill === "string")
            : [];
        }),
      ),
      left_running: rows.filter((row) => get(metadataOf(row), "left_running") === true).length,
      tokens: {
        first_step_input: usage("first_step_input"),
        peak_step_input: usage("peak_step_input"),
        fresh_input: usage("fresh_input"),
        cache_write: usage("cache_write"),
        cache_read: usage("cache_read"),
        output: usage("output"),
      },
      judge_tokens: Math.round(
        mean((r) => numberAt(get(get(r, "tokenUsage"), "assertions"), "total")),
      ),
      cost: mean((r) => numberAt(r, "cost")),
    };

    if ("topic" in meta) {
      const { topic, scenario, agent, variant, context_sha } = meta;

      const required = rows.flatMap((row) =>
        componentsOf(get(checklistOf(row), "componentResults")).flatMap(requiredName),
      );

      behaviors.push({
        ...{ topic, scenario, agent, variant, context_sha },
        ...aggregateGrades(verdict.trials),
        required: [...new Set(required)],
        ...run,
      });
    } else {
      const { skill, scenario, agent, variant, skill_use } = meta;

      entries.push({
        ...{ skill, scenario, agent, variant, skill_use },
        ...aggregateTrials(verdict.trials),
        ...run,
      });
    }
  }

  const treeSha = treeShaOf(entries);

  if (treeSha === "mixed" && !allowMixed) {
    throw new Error(
      `results span multiple skills-tree revisions (${[...new Set(entries.map((e) => e.skills_tree_sha))].join(", ")}); rerun stale ones or pass --allow-mixed`,
    );
  }

  return { treeSha, entries, behaviors, skipped, skippedKeys, retired };
}

function entryKey(e: Identity): string {
  const group = "topic" in e ? ["behaviors", e.topic] : [e.skill];

  return [...group, e.scenario, e.agent, e.variant].join("\0");
}

export function mergeScorecard<T extends Identity>(
  existing: Array<T>,
  fresh: Array<T>,
): { entries: Array<T>; carried: number } {
  const byKey = new Map<string, T>();

  for (const e of existing) {
    byKey.set(entryKey(e), e);
  }

  let carried = byKey.size;

  for (const e of fresh) {
    if (byKey.has(entryKey(e))) {
      carried--;
    }

    byKey.set(entryKey(e), e);
  }

  const entries = [...byKey.values()].sort((a, b) =>
    entryKey(a) < entryKey(b) ? -1 : entryKey(a) > entryKey(b) ? 1 : 0,
  );

  return { entries, carried };
}

export function treeShaOf(entries: Array<Source>): string {
  const shas = new Set(entries.map((e) => e.skills_tree_sha));

  return shas.size === 1 ? [...shas][0] : shas.size === 0 ? "none" : "mixed";
}

function hasMeasures(value: Record<string, unknown>): boolean {
  return (
    typeof value.latency_ms === "number" &&
    typeof value.steps === "number" &&
    typeof value.tool_calls === "number" &&
    isRecord(value.skills_loaded) &&
    Object.values(value.skills_loaded).every((count) => typeof count === "number") &&
    typeof value.left_running === "number" &&
    isRecord(value.tokens) &&
    typeof value.tokens.peak_step_input === "number" &&
    typeof value.judge_tokens === "number" &&
    typeof value.cost === "number"
  );
}

function hasGradeFields(value: Record<string, unknown>): boolean {
  return (
    typeof value.skills_tree_sha === "string" &&
    typeof value.trials === "number" &&
    typeof value.pass === "boolean" &&
    typeof value.passes === "number" &&
    typeof value.pass_rate === "number" &&
    typeof value.score === "number" &&
    typeof value.score_min === "number" &&
    typeof value.score_spread === "number" &&
    isRecord(value.required_failed) &&
    Object.values(value.required_failed).every((count) => typeof count === "number") &&
    typeof value.noisy === "boolean" &&
    typeof value.judge === "string" &&
    typeof value.isolated === "boolean" &&
    typeof value.opencode_version === "string" &&
    hasMeasures(value)
  );
}

function isScorecardEntry(value: unknown): value is ScorecardEntry {
  return (
    isRecord(value) &&
    isSkillIdentity(value) &&
    isSkillUse(value.skill_use) &&
    typeof value.skill_used === "number" &&
    typeof value.skill_used_rate === "number" &&
    hasGradeFields(value)
  );
}

function isBehaviorEntry(value: unknown): value is BehaviorEntry {
  return (
    isRecord(value) &&
    isBehaviorIdentity(value) &&
    typeof value.context_sha === "string" &&
    isStringArray(value.required) &&
    hasGradeFields(value)
  );
}

function readExistingScorecard(out: string): Array<ScorecardEntry | BehaviorEntry> {
  if (!fs.existsSync(out)) {
    return [];
  }

  let prev: unknown;

  try {
    prev = parseJson(fs.readFileSync(out, "utf8"));
  } catch {
    throw new Error(`existing scorecard ${out} is not valid JSON; refusing to overwrite it`);
  }

  const record = isRecord(prev) ? prev : {};
  const scenarios = record.scenarios;
  const behaviors = record.behaviors === undefined ? [] : record.behaviors;

  if (!isArray(scenarios)) {
    throw new Error(`existing scorecard ${out} has no scenarios array; refusing to overwrite it`);
  }

  if (!isArray(behaviors)) {
    throw new Error(`existing scorecard ${out} has unreadable behaviors; refusing to overwrite it`);
  }

  const behaviorRows: Array<BehaviorEntry> = [];

  for (const row of behaviors) {
    if (!isBehaviorEntry(row)) {
      throw new Error(
        `existing scorecard ${out} has unreadable behaviors; refusing to overwrite it`,
      );
    }

    behaviorRows.push(row);
  }

  const skillRows: Array<ScorecardEntry> = [];

  for (const row of scenarios) {
    if (!isScorecardEntry(row)) {
      throw new Error(
        `existing scorecard ${out} was written by an older version; move it away, then summarize again`,
      );
    }

    skillRows.push(row);
  }

  return [...skillRows, ...behaviorRows];
}

function assertOneRevision(behaviors: Array<BehaviorEntry>): void {
  const rerun = "rerun stale ones or pass --allow-mixed";

  if (treeShaOf(behaviors) === "mixed") {
    throw new Error(`behavior results span multiple revisions of the root; ${rerun}`);
  }

  for (const { variant, context_sha } of behaviors) {
    if (behaviors.some((e) => e.variant === variant && e.context_sha !== context_sha)) {
      throw new Error(`results span multiple revisions of the context ${variant}; ${rerun}`);
    }
  }
}

function passing(rows: Array<{ pass: boolean }>): number {
  return rows.filter((e) => e.pass).length;
}

function cmdSummarize(argv: Array<string>): void {
  const { positional, flags } = parseArgs(argv);

  if (positional.length > 0) {
    fail("usage: skillcheck summarize [--root DIR] [--allow-mixed]");
  }

  const root = resolveRoot(flags);
  const dirs = stateDirs(root);

  if (!fs.existsSync(dirs.results)) {
    fail(`no results directory at ${dirs.results}; run some evals first`);
  }

  const isLive = liveTest(root);
  const allowMixed = flags.get("--allow-mixed") === true;

  const {
    entries,
    behaviors,
    skipped,
    skippedKeys,
    retired: retiredResults,
  } = reduceResults(dirs.results, allowMixed, isLive);

  fs.mkdirSync(dirs.scorecards, { recursive: true });
  const out = path.join(dirs.scorecards, `${new Date().toISOString().slice(0, 10)}.json`);
  const previous = readExistingScorecard(out);
  const existing = previous.filter(isLive);

  for (const e of previous) {
    if (!isLive(e)) {
      retiredResults.add(entryKey(e));
    }
  }

  const retired = retiredResults.size;

  if (existing.some((entry) => skippedKeys.has(entryKey(entry)))) {
    throw new Error(
      "skipped rerun matches an existing score; refusing to carry it or overwrite the scorecard",
    );
  }

  const fresh = [...entries, ...behaviors];
  const merged = mergeScorecard(existing, fresh);
  const skillRows = merged.entries.filter((e): e is ScorecardEntry => "skill" in e);
  const behaviorRows = merged.entries.filter((e): e is BehaviorEntry => "topic" in e);
  const treeSha = treeShaOf(skillRows);

  if (treeSha === "mixed" && !allowMixed) {
    throw new Error(
      "scorecard spans multiple skills-tree revisions; rerun stale ones or pass --allow-mixed",
    );
  }

  if (!allowMixed) {
    assertOneRevision(behaviorRows);
  }

  assertUniformConfig(skillRows, allowMixed);
  assertUniformConfig(behaviorRows, allowMixed);

  const scorecard = {
    ran_at: new Date().toISOString(),
    skills_tree_sha: treeSha,
    scenarios: skillRows,
    behaviors: behaviorRows,
  };

  fs.writeFileSync(out, JSON.stringify(scorecard, null, 2) + "\n");

  if (retired > 0) {
    console.log(`dropped ${retired} row(s) for scenarios no longer in the tree`);
  }

  const scenarios = skillRows.filter((e) => e.variant !== "control");

  const tested =
    behaviorRows.length === 0
      ? ""
      : `${behaviorRows.length} behavior result(s), ${passing(behaviorRows)} passing, `;

  console.log(
    `${out}: ${scenarios.length} scenario(s), ${passing(scenarios)} passing, ${skillRows.length - scenarios.length} control(s), ${tested}${skipped.length} skipped file(s)`,
  );

  if (existing.length > 0) {
    console.log(
      `merged into today's scorecard: ${fresh.length} from this run, ${merged.carried} carried over`,
    );
  }

  if (skillRows.length > 0 || behaviorRows.length === 0) {
    console.log(`\n${formatSkillTable(summarizeSkills(skillRows))}`);
  }

  if (behaviorRows.length > 0) {
    console.log(`\n${formatBehaviorTable(behaviorRows)}\n`);
  }

  for (const e of merged.entries.filter((x) => x.noisy)) {
    const group = "topic" in e ? e.topic : e.skill;
    console.log(`NOISY ${group}/${e.scenario} (${e.agent}, ${e.variant}) ${formatStats(e)}`);
  }

  for (const s of summarizeSkills(skillRows)) {
    for (const scenario of s.no_lift) {
      console.log(`NO LIFT ${s.skill}/${scenario} (${s.agent}): passes without the skill`);
    }
  }
}

export interface SkillSummary {
  skill: string;
  agent: string;
  results: number;
  passing: number;
  compared: number;
  score: Partial<Record<Variant, number>>;
  peak: Partial<Record<Variant, number>>;
  load_rate: number | null;
  redundant_load_rate: number | null;
  noisy: number;
  no_lift: Array<string>;
}

const meanOf = (rows: Array<ScorecardEntry>, of: (row: ScorecardEntry) => number): number | null =>
  rows.length === 0 ? null : round4(rows.reduce((sum, row) => sum + of(row), 0) / rows.length);

function summarizeSkill(rows: Array<ScorecardEntry>): SkillSummary {
  const [{ skill, agent }] = rows;
  const withSkill = rows.filter((e) => e.variant !== "control");
  const nearMisses = withSkill.filter((e) => e.skill_use === "forbidden");
  const work = rows.filter((e) => e.skill_use !== "forbidden");
  const variants = VARIANTS.filter((v) => work.some((e) => e.variant === v));

  const has = (scenario: string, variant: Variant) =>
    work.some((e) => e.scenario === scenario && e.variant === variant);

  const shared = work.filter((e) => variants.every((v) => has(e.scenario, v)));

  const perVariant = (of: (row: ScorecardEntry) => number): Partial<Record<Variant, number>> =>
    Object.fromEntries(
      variants.flatMap((v) => {
        const mean = meanOf(
          shared.filter((e) => e.variant === v),
          of,
        );

        return mean === null ? [] : [[v, mean]];
      }),
    );

  return {
    skill,
    agent,
    results: withSkill.length,
    passing: withSkill.filter((e) => e.pass).length,
    compared: new Set(shared.map((e) => e.scenario)).size,
    score: perVariant((e) => e.score),
    peak: perVariant((e) => e.tokens.peak_step_input),
    load_rate: meanOf(
      work.filter((e) => e.variant === "auto" && e.skill_use === "required"),
      (e) => e.skill_used_rate,
    ),
    redundant_load_rate: meanOf(nearMisses, (e) => e.skill_used_rate),
    noisy: withSkill.filter((e) => e.noisy).length,
    no_lift: work.flatMap((e) =>
      e.variant === "control" && e.pass && (has(e.scenario, "named") || has(e.scenario, "auto"))
        ? [e.scenario]
        : [],
    ),
  };
}

function groupBy<T>(entries: Array<T>, keyOf: (entry: T) => string): Array<Array<T>> {
  const groups = new Map<string, Array<T>>();

  for (const e of entries) {
    const key = keyOf(e);
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }

  return [...groups.values()];
}

export function summarizeSkills(entries: Array<ScorecardEntry>): Array<SkillSummary> {
  return groupBy(entries, (e) => `${e.skill}\0${e.agent}`).map(summarizeSkill);
}

const rate = (value: number | null | undefined): string => value?.toFixed(2) ?? "-";

export function formatSkillTable(rows: Array<SkillSummary>): string {
  const ran = VARIANTS.filter((v) => rows.some((r) => r.score[v] !== undefined));

  const columns: Array<[group: string, name: string, cell: (row: SkillSummary) => string]> = [
    ["", "skill", (r) => r.skill],
    ["", "agent", (r) => r.agent],
    ["", "pass^k", (r) => `${r.passing}/${r.results}`],
    ["", "compared", (r) => String(r.compared)],
    ...ran.map((v, i): (typeof columns)[number] => [
      i === 0 ? "score" : "",
      v,
      (r) => rate(r.score[v]),
    ]),
    ...ran.map((v, i): (typeof columns)[number] => [
      i === 0 ? "peak context" : "",
      v,
      (r) => String(r.peak[v] === undefined ? "-" : Math.round(r.peak[v])),
    ]),
    ["", "loaded", (r) => rate(r.load_rate)],
    ["", "redundant", (r) => rate(r.redundant_load_rate)],
    ["", "noisy", (r) => String(r.noisy)],
  ];

  return formatTable([
    columns.map(([group]) => group),
    columns.map(([, name]) => name),
    ...rows.map((r) => columns.map(([, , cell]) => cell(r))),
  ]);
}

export function formatBehaviorTable(entries: Array<BehaviorEntry>): string {
  const contexts = [...new Set(entries.map((e) => e.variant))].sort(
    (a, b) => Number(b === NO_CONTEXT) - Number(a === NO_CONTEXT) || (a < b ? -1 : 1),
  );

  const rows = groupBy(entries, (e) => [e.topic, e.scenario, e.agent].join("\0"));

  return formatTable([
    ["behavior", "agent", ...contexts],
    ...rows.flatMap((row) => {
      const [{ topic, scenario, agent }] = row;
      const ran = contexts.map((name) => row.find((e) => e.variant === name));

      return [
        [`${topic}/${scenario}`, agent, ...ran.map((e) => rate(e?.score))],
        ...[...new Set(row.flatMap((e) => e.required))].map((item) => [
          "",
          "",
          ...ran.map((e) =>
            e?.required.includes(item) === true
              ? `${item}: ${e.required_failed[item] ?? 0} of ${e.trials}`
              : "",
          ),
        ]),
      ];
    }),
  ]);
}

function formatTable(table: Array<Array<string>>): string {
  const widths = table[0].map((_, i) => Math.max(...table.map((line) => line[i].length)));

  return table
    .map((line) =>
      line
        .map((cell, i) => cell.padEnd(widths[i]))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

function cmdLint(argv: Array<string>): void {
  const { errors, count, behaviors } = lintSkills(resolveLintRoot(argv, "skillcheck lint"));

  if (errors.length > 0) {
    for (const e of errors) {
      console.error(e);
    }

    console.error(`skill lint: ${errors.length} error(s) across ${count} package(s)`);
    process.exit(1);
  }

  const scenarios = behaviors === 0 ? "" : `, ${behaviors} behavior scenario(s) clean`;
  console.log(`skill lint: ${count} package(s) clean${scenarios}`);
}

function isMainModule(): boolean {
  const entry = process.argv[1];

  if (entry === undefined) {
    return false;
  }

  try {
    return fs.realpathSync(entry) === fs.realpathSync(import.meta.filename);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const [cmd, ...rest] = process.argv.slice(2);

  try {
    if (cmd === "run") {
      cmdRun(rest);
    } else if (cmd === "sweep") {
      cmdSweep(rest);
    } else if (cmd === "summarize") {
      cmdSummarize(rest);
    } else if (cmd === "lint") {
      cmdLint(rest);
    } else {
      fail("usage: skillcheck <lint|run|sweep|summarize> ...");
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}
