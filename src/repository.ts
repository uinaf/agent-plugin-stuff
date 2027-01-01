import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { get, isRecord, isStringArray, parseJson } from "./json.ts";
import {
  agentIds,
  giveToAgent,
  killIn,
  privateEnv,
  removeDir,
  SKIPPED_DIRS,
  tempDir,
} from "./sandbox.ts";
import type { UserIds } from "./sandbox.ts";

const START_GIT = "start.git";
const START = "start.json";

interface Start {
  base: string;
  tree: string;
  skills: Array<string>;
}

export interface Changes {
  diff: string;
  unread: string;
  skills: Array<string>;
}

// SAFETY: a clean environment, so neither the operator's Git settings nor an outer GIT_DIR can reach a trial.
function git(args: Array<string>, cwd: string, ids: UserIds): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 2 ** 28,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_LITERAL_PATHSPECS: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
    ...ids,
  }).trim();
}

export function createRepository(workdir: string): void {
  const run = (...args: Array<string>) => git(args, workdir, agentIds());
  const info = path.join(workdir, ".git", "info");
  run("init", "--quiet", "--initial-branch=main");
  run("config", "user.name", "Dev");
  run("config", "user.email", "dev@example.com");
  fs.mkdirSync(info, { recursive: true });
  fs.appendFileSync(path.join(info, "exclude"), `${[...SKIPPED_DIRS].join("\n")}\n`);
  run("add", "--all");
  run("commit", "--quiet", "--allow-empty", "--message", "chore: initial import");
}

export function hideFromGit(workdir: string, files: Array<string>): void {
  const lines = files.map((file) => `/${file.replaceAll(/[\\*?[\]\s]/g, String.raw`\$&`)}\n`);

  for (const gitDir of [path.join(workdir, ".git"), path.join(path.dirname(workdir), START_GIT)]) {
    fs.appendFileSync(path.join(gitDir, "info", "exclude"), lines.join(""));
  }
}

const SETUP_TIMEOUT_MS = 2 * 60_000;

export function runSetup(script: string, workdir: string): void {
  const home = tempDir();
  const ids = agentIds();
  giveToAgent(home);

  try {
    const result = spawnSync("bash", ["-c", script], {
      cwd: workdir,
      encoding: "utf8",
      env: privateEnv(home, home),
      killSignal: "SIGKILL",
      stdio: ["ignore", "ignore", "pipe"],
      timeout: SETUP_TIMEOUT_MS,
      ...ids,
    });

    if (result.status !== 0) {
      const why = result.error?.message ?? `exited ${result.status ?? result.signal}`;
      throw new Error(`setup.sh ${why}: ${(result.stderr ?? "").trim().slice(-1000)}`);
    }
  } finally {
    killIn([workdir, home], ids);
    removeDir(home);
  }
}

const inStart = (trialDir: string, tree: string, ...args: Array<string>): string =>
  git(
    [
      `--git-dir=${path.join(trialDir, START_GIT)}`,
      `--work-tree=${tree}`,
      ...["-c", "core.quotePath=false", ...args],
    ],
    tree,
    {},
  );

function isStart(value: unknown): value is Start {
  return (
    isRecord(value) &&
    typeof value.base === "string" &&
    typeof value.tree === "string" &&
    isStringArray(value.skills)
  );
}

function readStart(trialDir: string): Start | undefined {
  const file = path.join(trialDir, START);

  if (!fs.existsSync(file)) {
    return undefined;
  }

  const raw = parseJson(fs.readFileSync(file, "utf8"));

  if (!isStart(raw)) {
    throw new Error(`${file}: invalid start state`);
  }

  return raw;
}

// SAFETY: grading reads this copy of the repository, because the agent can rewrite its own.
export function recordStart(
  workdir: string,
  protectedPaths: Array<string>,
  skills: Array<string>,
): void {
  const trialDir = path.dirname(workdir);
  const gitDir = path.join(trialDir, START_GIT);
  fs.mkdirSync(gitDir, { mode: 0o700 });
  fs.cpSync(path.join(workdir, ".git"), gitDir, { recursive: true });

  const base = inStart(trialDir, workdir, "rev-parse", "HEAD");

  for (const file of protectedPaths) {
    if (inStart(trialDir, workdir, "ls-tree", "--name-only", base, "--", file) === "") {
      throw new Error(`protected path is not in the commit the agent starts from: ${file}`);
    }
  }

  inStart(trialDir, workdir, "add", "--all");
  const start: Start = { base, tree: inStart(trialDir, workdir, "write-tree"), skills };
  fs.writeFileSync(path.join(trialDir, START), JSON.stringify(start), { mode: 0o600 });
}

export function restoreStart(
  workdir: string,
  copy: string,
  protectedPaths: Array<string>,
): string | undefined {
  const trialDir = path.dirname(workdir);
  const start = readStart(trialDir);

  if (start !== undefined && protectedPaths.length > 0) {
    const source = `--source=${start.base}`;
    inStart(trialDir, copy, "restore", "--overlay", "--worktree", source, "--", ...protectedPaths);
  }

  return start?.base;
}

export function changesSinceStart(workdir: string): Changes | undefined {
  const trialDir = path.dirname(workdir);
  const start = readStart(trialDir);

  if (start === undefined) {
    return undefined;
  }

  let unread = "";

  try {
    inStart(trialDir, workdir, "add", "--all", "--ignore-errors");
  } catch (error) {
    unread = String(get(error, "stderr") ?? error).trim();
  }

  const how = ["--cached", "--stat=200", "--patch", "--no-ext-diff", "--no-textconv"];

  return {
    diff: inStart(trialDir, workdir, "diff", ...how, start.tree),
    unread,
    skills: start.skills,
  };
}
