#!/usr/bin/env node

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { lintSkills } from "./lint.ts";
import { assertModel, opencodeVersion } from "./opencode-provider.ts";
import type { Usage } from "./opencode-provider.ts";
import {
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
import { isIsolated } from "./sandbox.ts";

const here = import.meta.dirname;
const packageDir = path.resolve(here, "..");

const selfExt = path.extname(import.meta.filename);

export function toolVersion(): string {
  return JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8")).version;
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

export function resolveRoot(flags: Map<string, string | true>): string {
  return path.resolve((flags.get("--root") as string | undefined) ?? process.cwd());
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

function invocation(flags: Map<string, string | true>): Pick<RunOptions, "control" | "invocation"> {
  const control = flags.get("--control") === true;
  const value = flags.get("--invocation");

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
    ...invocation(flags),
    trials: flags.has("--trials")
      ? parsePositiveInt("--trials", flags.get("--trials") as string)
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

function preflight(opts: RunOptions): string {
  if (resolvePackageDir("promptfoo") === undefined) {
    const range = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"))
      .peerDependencies.promptfoo;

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

  if (version === undefined || !version.startsWith("2.")) {
    missing([
      `missing eval command: opencode 2${version === undefined ? "" : `, found ${version}`}`,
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

  const bin: unknown = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).bin;
  const rel = typeof bin === "string" ? bin : (bin as Record<string, string> | null)?.promptfoo;

  if (typeof rel !== "string") {
    throw new Error(`promptfoo at ${dir} declares no bin`);
  }

  return path.join(dir, rel);
}

interface RunOutcome {
  name: string;
  rc?: number;
  resultPath: string;
  stats?: TrialStats;
  error?: string;
}

export interface Trial {
  score: number;
  pass: boolean;
  skillUsed: boolean;
  failedRequired?: Array<string>;
}

export type Verdict = { trials: Array<Trial> } | { error: string };

interface Stats {
  successes?: number;
  failures?: number;
  errors?: number;
}

interface Component {
  score?: unknown;
  pass?: unknown;
  assertion?: { type?: unknown; metric?: unknown; config?: { required?: unknown } | null } | null;
  metadata?: { assertionSet?: { type?: unknown }; graderError?: unknown } | null;
  reason?: unknown;
  componentResults?: unknown;
}

const GRADED_REASONS = new Set([0, 1]);

// SAFETY: an errored trial stays an ERROR (exit 2); scoring it 0 would masquerade as a judge's verdict.
const ERRORED_REASON = 2;

export function classifyResult(raw: unknown, expectedTrials?: number): Verdict {
  const root = raw as { results?: { results?: unknown; stats?: Stats | null } } | undefined;
  const rows = root?.results?.results;

  if (!Array.isArray(rows) || rows.length === 0) {
    return { error: "promptfoo output carried no result" };
  }

  if (expectedTrials !== undefined && rows.length !== expectedTrials) {
    return { error: `promptfoo returned ${rows.length} of ${expectedTrials} trials` };
  }

  const stats = rows.length === 1 ? (root?.results?.stats ?? undefined) : undefined;
  const trials: Array<Trial> = [];

  for (const [i, row] of rows.entries()) {
    const verdict = classifyRow(row, stats);

    if ("error" in verdict) {
      return { error: rows.length === 1 ? verdict.error : `trial ${i + 1}: ${verdict.error}` };
    }

    trials.push(verdict);
  }

  return { trials };
}

function classifyRow(raw: unknown, stats: Stats | undefined): Trial | { error: string } {
  const res = raw as
    | {
        error?: unknown;
        score?: unknown;
        success?: unknown;
        failureReason?: unknown;
        gradingResult?: { componentResults?: unknown } | null;
      }
    | null
    | undefined;

  if (res === undefined || res === null) {
    return { error: "promptfoo output carried no result" };
  }

  const message = typeof res.error === "string" ? res.error.trim() : "";

  if (res.failureReason === ERRORED_REASON) {
    return { error: message || "promptfoo reported an errored test" };
  }

  const graded =
    GRADED_REASONS.has(res.failureReason as number) ||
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

  if (typeof res.score !== "number" || typeof res.success !== "boolean") {
    return { error: "promptfoo result carried no usable score" };
  }

  const components = Array.isArray(res.gradingResult?.componentResults)
    ? (res.gradingResult.componentResults as Array<Component | null>)
    : [];

  const checklist = components.find((c) => c?.metadata?.assertionSet?.type === "assert-set");

  const skillUsed = components.find(
    (c) => c?.assertion?.type === "skill-used" || c?.assertion?.metric === "skill-used",
  );

  if (typeof checklist?.score !== "number" || typeof skillUsed?.score !== "number") {
    return { error: "promptfoo result carried no checklist or skill-used verdict" };
  }

  const items = Array.isArray(checklist.componentResults)
    ? (checklist.componentResults as Array<Component | null>)
    : [];

  const gradingError = items.find((c) => c?.metadata?.graderError === true);

  if (gradingError) {
    const reason = typeof gradingError.reason === "string" ? gradingError.reason.trim() : "";

    return { error: `grading failed${reason ? `: ${reason.slice(0, 300)}` : ""}` };
  }

  const failedRequired = items.flatMap((c) => {
    const name = c?.assertion?.config?.required;

    return typeof name === "string" && !(Number(c?.score) >= PASS_THRESHOLD) ? [name] : [];
  });

  return {
    score: checklist.score,
    pass: res.success && failedRequired.length === 0,
    skillUsed: skillUsed.score >= 1,
    ...(failedRequired.length > 0 ? { failedRequired } : {}),
  };
}

export const NOISY_SPREAD = 0.2;

export interface TrialStats {
  trials: number;
  pass: boolean;
  passes: number;
  pass_rate: number;
  score: number;
  score_min: number;
  score_spread: number;
  required_failed: Record<string, number>;
  skill_used: number;
  skill_used_rate: number;
  noisy: boolean;
}

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

function countTrials(names: Array<Array<string>>): Record<string, number> {
  const counts = new Map<string, number>();

  for (const name of names.flatMap((trial) => [...new Set(trial)])) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }

  return Object.fromEntries(counts);
}

export function aggregateTrials(trials: Array<Trial>): TrialStats {
  if (trials.length === 0) {
    throw new Error("cannot aggregate zero trials");
  }

  const scores = trials.map((t) => t.score);
  const passes = trials.filter((t) => t.pass).length;
  const min = Math.min(...scores);
  const spread = Math.max(...scores) - min;
  const skillUsed = trials.filter((t) => t.skillUsed).length;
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
    skill_used: skillUsed,
    skill_used_rate: round4(skillUsed / trials.length),
    noisy: (passes > 0 && passes < trials.length) || spread >= NOISY_SPREAD - 1e-9,
  };
}

export function formatStats(s: TrialStats): string {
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
    `skill-used=${s.skill_used}/${s.trials}`,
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

function cleanRevision(root: string): string | undefined {
  const changes = sourceGit(root, ["status", "--porcelain", "--", "skills", "evals", "cli"]);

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
  const revision = cleanRevision(root);
  const dirs = stateDirs(root);
  ensurePrivateDir(dirs.scratch);

  const { skill, scenario } = locate(scenarioDir);
  const variant = variantFor(scenarioDir, opts);
  const name = runNameFor(scenarioDir, opts.agent, variant);
  fs.mkdirSync(dirs.results, { recursive: true });
  const resultPath = path.join(dirs.results, `${name}.json`);

  const identity: Identity = { skill, scenario, variant, agent: opts.agent };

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
    verdict = classifyResult(JSON.parse(fs.readFileSync(resultPath, "utf8")), opts.trials ?? 1);
  } catch {
    verdict = { error: "promptfoo produced no parseable result file" };
  }

  if ("error" in verdict) {
    return { ...outcome, error: verdict.error };
  }

  outcome.stats = aggregateTrials(verdict.trials);

  fs.writeFileSync(
    metaPath(resultPath),
    JSON.stringify(
      {
        skills_tree_sha: sha,
        clean_source: revision === sha && cleanRevision(root) === sha,
        ...identity,
        skill_use: run.skill_use,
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

export function liveScenarios(root: string): Set<string> | undefined {
  const cli = path.join(root, "cli");

  const hasTree =
    fs.existsSync(path.join(root, "skills")) ||
    (fs.existsSync(cli) &&
      fs.readdirSync(cli).some((d) => fs.existsSync(path.join(cli, d, "skills"))));

  if (!hasTree) {
    return undefined;
  }

  return new Set(
    discoverScenarios(root).map((dir) => {
      const { skill, scenario } = locate(dir);

      return `${skill}\0${scenario}`;
    }),
  );
}

function isLive(live: Set<string> | undefined, e: { skill: string; scenario: string }): boolean {
  return live === undefined || live.has(`${e.skill}\0${e.scenario}`);
}

function discoverScenarios(root: string): Array<string> {
  return scenarioDirs(root).filter((dir) =>
    ["task.md", "criteria.json"].every((file) => fs.existsSync(path.join(dir, file))),
  );
}

const RUN_FLAGS =
  "--agent PROVIDER/MODEL[#VARIANT] --judge PROVIDER/MODEL[#VARIANT] [--config FILE] [--root DIR] [--trials K] [--control | --invocation named|auto]";

function warnHostRun(): void {
  if (isIsolated()) {
    return;
  }

  console.error(
    "warning: host run; the agent can read and change this machine's files by absolute path, so scores are not isolated. Run in the isolated image: docs/usage.md#isolated-runs",
  );
}

function skipOf(scenarioDir: string, variant: Variant): string | undefined {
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

  let passed = 0,
    failed = 0,
    errored = 0,
    reused = 0,
    skipped = 0;

  for (const dir of discoverScenarios(root)) {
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
          : classifyResult(readJson(resultPath), meta.trials);

      const sameSource =
        meta?.clean_source === true && meta.skills_tree_sha === cleanRevision(root);

      const used = meta === undefined ? "" : describeConfig(meta);

      if ("trials" in verdict && sameSource && used === wanted) {
        const stats = aggregateTrials(verdict.trials);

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

const SKILL_USES: ReadonlyArray<unknown> = [
  "required",
  "optional",
  "forbidden",
] satisfies Array<SkillUse>;

interface Identity {
  skill: string;
  scenario: string;
  agent: string;
  variant: Variant;
}

interface Meta extends Identity, RunConfig {
  skill_use: SkillUse;
  skills_tree_sha: string;
  clean_source: boolean;
  opencode_version: string;
}

export interface ScorecardEntry extends Identity, TrialStats, RunConfig {
  skill_use: SkillUse;
  skills_tree_sha: string;
  opencode_version: string;
  latency_ms: number;
  steps: number;
  tool_calls: number;
  skills_loaded: Record<string, number>;
  left_running: number;
  tokens: Omit<Usage, "steps">;
  judge_tokens: number;
  cost: number;
}

function isIdentity(value: unknown): value is Identity {
  const v = value as Partial<Identity> | null | undefined;

  return (
    typeof v?.skill === "string" &&
    typeof v.scenario === "string" &&
    typeof v.agent === "string" &&
    (VARIANTS as ReadonlyArray<unknown>).includes(v.variant)
  );
}

function readMeta(file: string): Meta | undefined {
  const value = readJson(file);
  const v = value as Partial<Meta> | null | undefined;

  return isIdentity(value) &&
    typeof v?.judge === "string" &&
    typeof v.trials === "number" &&
    typeof v.isolated === "boolean" &&
    SKILL_USES.includes(v.skill_use) &&
    typeof v.skills_tree_sha === "string"
    ? (value as Meta)
    : undefined;
}

interface Row {
  latencyMs?: number;
  cost?: number;
  tokenUsage?: { assertions?: { total?: number } };
  response?: {
    metadata?: {
      toolCalls?: Array<unknown>;
      usage?: Usage;
      skills?: Array<string>;
      left_running?: boolean;
    };
  };
}

export function reduceResults(
  dir: string,
  allowMixed: boolean,
  live?: Set<string>,
): {
  treeSha: string;
  entries: Array<ScorecardEntry>;
  skipped: Array<string>;
  skippedKeys: Set<string>;
  retired: Set<string>;
} {
  const entries: Array<ScorecardEntry> = [];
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

    if (identity !== undefined && !isLive(live, identity)) {
      retired.add(entryKey(identity));
      continue;
    }

    const raw = readJson(resultPath);

    const verdict: Verdict = incomplete.has(f)
      ? { error: "attempt did not complete with a graded result" }
      : meta === undefined
        ? { error: "no run metadata" }
        : classifyResult(raw, meta.trials);

    if (meta === undefined || "error" in verdict) {
      console.error(`skipping ${f}: ${"error" in verdict ? verdict.error : "no run metadata"}`);
      skipped.push(f);

      if (identity !== undefined) {
        skippedKeys.add(entryKey(identity));
      }

      continue;
    }

    const rows = (raw as { results: { results: Array<Row> } }).results.results;

    const mean = (of: (row: Row) => number | undefined) =>
      rows.reduce((total, row) => total + (of(row) ?? 0), 0) / rows.length;

    const usage = (key: keyof Usage) => Math.round(mean((r) => r.response?.metadata?.usage?.[key]));

    entries.push({
      skill: meta.skill,
      scenario: meta.scenario,
      agent: meta.agent,
      variant: meta.variant,
      skill_use: meta.skill_use,
      skills_tree_sha: meta.skills_tree_sha,
      ...aggregateTrials(verdict.trials),
      judge: meta.judge,
      isolated: meta.isolated,
      opencode_version: meta.opencode_version,
      latency_ms: Math.round(mean((r) => r.latencyMs)),
      steps: round4(mean((r) => r.response?.metadata?.usage?.steps)),
      tool_calls: round4(mean((r) => r.response?.metadata?.toolCalls?.length)),
      skills_loaded: countTrials(rows.map((row) => row.response?.metadata?.skills ?? [])),
      left_running: rows.filter((row) => row.response?.metadata?.left_running === true).length,
      tokens: {
        first_step_input: usage("first_step_input"),
        peak_step_input: usage("peak_step_input"),
        fresh_input: usage("fresh_input"),
        cache_write: usage("cache_write"),
        cache_read: usage("cache_read"),
        output: usage("output"),
      },
      judge_tokens: Math.round(mean((r) => r.tokenUsage?.assertions?.total)),
      cost: mean((r) => r.cost),
    });
  }

  const treeSha = treeShaOf(entries);

  if (treeSha === "mixed" && !allowMixed) {
    throw new Error(
      `results span multiple skills-tree revisions (${[...new Set(entries.map((e) => e.skills_tree_sha))].join(", ")}); rerun stale ones or pass --allow-mixed`,
    );
  }

  return { treeSha, entries, skipped, skippedKeys, retired };
}

function entryKey(e: Identity): string {
  return [e.skill, e.scenario, e.agent, e.variant].join("\0");
}

export function mergeScorecard(
  existing: Array<ScorecardEntry>,
  fresh: Array<ScorecardEntry>,
): { entries: Array<ScorecardEntry>; carried: number } {
  const byKey = new Map<string, ScorecardEntry>();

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

export function treeShaOf(entries: Array<ScorecardEntry>): string {
  const shas = new Set(entries.map((e) => e.skills_tree_sha));

  return shas.size === 1 ? [...shas][0] : shas.size === 0 ? "none" : "mixed";
}

function readExistingScorecard(out: string): Array<ScorecardEntry> {
  if (!fs.existsSync(out)) {
    return [];
  }

  let prev: unknown;

  try {
    prev = JSON.parse(fs.readFileSync(out, "utf8"));
  } catch {
    throw new Error(`existing scorecard ${out} is not valid JSON; refusing to overwrite it`);
  }

  const scenarios = (prev as { scenarios?: unknown } | undefined)?.scenarios;

  if (!Array.isArray(scenarios)) {
    throw new Error(`existing scorecard ${out} has no scenarios array; refusing to overwrite it`);
  }

  if (!scenarios.every((row) => isIdentity(row) && "required_failed" in row)) {
    throw new Error(
      `existing scorecard ${out} was written by an older version; move it away, then summarize again`,
    );
  }

  return scenarios as Array<ScorecardEntry>;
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

  const live = liveScenarios(root);

  const {
    entries,
    skipped,
    skippedKeys,
    retired: retiredResults,
  } = reduceResults(dirs.results, flags.get("--allow-mixed") === true, live);

  fs.mkdirSync(dirs.scorecards, { recursive: true });
  const out = path.join(dirs.scorecards, `${new Date().toISOString().slice(0, 10)}.json`);
  const previous = readExistingScorecard(out);
  const existing = previous.filter((e) => isLive(live, e));

  for (const e of previous) {
    if (!isLive(live, e)) {
      retiredResults.add(entryKey(e));
    }
  }

  const retired = retiredResults.size;

  if (existing.some((entry) => skippedKeys.has(entryKey(entry)))) {
    throw new Error(
      "skipped rerun matches an existing score; refusing to carry it or overwrite the scorecard",
    );
  }

  const merged = mergeScorecard(existing, entries);
  const treeSha = treeShaOf(merged.entries);
  const allowMixed = flags.get("--allow-mixed") === true;

  if (treeSha === "mixed" && !allowMixed) {
    throw new Error(
      "scorecard spans multiple skills-tree revisions; rerun stale ones or pass --allow-mixed",
    );
  }

  assertUniformConfig(merged.entries, allowMixed);

  const scorecard = {
    ran_at: new Date().toISOString(),
    skills_tree_sha: treeSha,
    scenarios: merged.entries,
  };

  fs.writeFileSync(out, JSON.stringify(scorecard, null, 2) + "\n");

  if (retired > 0) {
    console.log(`dropped ${retired} row(s) for scenarios no longer in the tree`);
  }

  const scenarios = merged.entries.filter((e) => e.variant !== "control");
  console.log(
    `${out}: ${scenarios.length} scenario(s), ${scenarios.filter((e) => e.pass).length} passing, ${merged.entries.length - scenarios.length} control(s), ${skipped.length} skipped file(s)`,
  );

  if (existing.length > 0) {
    console.log(
      `merged into today's scorecard: ${entries.length} from this run, ${merged.carried} carried over`,
    );
  }

  console.log(`\n${formatSkillTable(summarizeSkills(merged.entries))}`);

  for (const e of merged.entries.filter((x) => x.noisy)) {
    console.log(`NOISY ${e.skill}/${e.scenario} (${e.agent}, ${e.variant}) ${formatStats(e)}`);
  }

  for (const s of summarizeSkills(merged.entries)) {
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

export function summarizeSkills(entries: Array<ScorecardEntry>): Array<SkillSummary> {
  const groups = new Map<string, Array<ScorecardEntry>>();

  for (const e of entries) {
    const key = `${e.skill}\0${e.agent}`;
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }

  return [...groups.values()].map(summarizeSkill);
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

  const table = [
    columns.map(([group]) => group),
    columns.map(([, name]) => name),
    ...rows.map((r) => columns.map(([, , cell]) => cell(r))),
  ];

  const widths = columns.map((_, i) => Math.max(...table.map((line) => line[i].length)));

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
  const { positional, flags } = parseArgs(argv);

  if (positional.length > 1) {
    fail("usage: skillcheck lint [<root>] [--root DIR]");
  }

  const root = positional.length === 1 ? path.resolve(positional[0]) : resolveRoot(flags);
  const { errors, count } = lintSkills(root);

  if (errors.length > 0) {
    for (const e of errors) {
      console.error(e);
    }

    console.error(`skill lint: ${errors.length} error(s) across ${count} package(s)`);
    process.exit(1);
  }

  console.log(`skill lint: ${count} package(s) clean`);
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
