import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { agentIds, giveToAgent, killIn, privateEnv, removeDir, tempDir } from "./sandbox.ts";
import type { UserIds } from "./sandbox.ts";
import { SKIPPED_DIRS } from "./transform.ts";

const START_GIT = "start.git";
const START = "start.json";

interface Start {
  base: string;
}

// SAFETY: a clean environment, so neither the operator's Git settings nor an outer GIT_DIR can reach a trial.
function git(args: Array<string>, cwd: string, ids: UserIds): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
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

// SAFETY: grading reads this copy of the repository, because the agent can rewrite its own.
export function recordStart(workdir: string, protectedPaths: Array<string>): void {
  const trialDir = path.dirname(workdir);
  const gitDir = path.join(trialDir, START_GIT);
  fs.mkdirSync(gitDir, { mode: 0o700 });
  fs.cpSync(path.join(workdir, ".git"), gitDir, { recursive: true });

  const at = (...args: Array<string>) =>
    git([`--git-dir=${gitDir}`, `--work-tree=${workdir}`, ...args], workdir, {});

  const start: Start = { base: at("rev-parse", "HEAD") };

  for (const file of protectedPaths) {
    if (at("ls-tree", "--name-only", start.base, "--", file) === "") {
      throw new Error(`protected path is not in the commit the agent starts from: ${file}`);
    }
  }

  fs.writeFileSync(path.join(trialDir, START), JSON.stringify(start), { mode: 0o600 });
}

export function restoreStart(
  workdir: string,
  copy: string,
  protectedPaths: Array<string>,
): string | undefined {
  const trialDir = path.dirname(workdir);
  const file = path.join(trialDir, START);

  if (!fs.existsSync(file)) {
    return undefined;
  }

  const { base }: Start = JSON.parse(fs.readFileSync(file, "utf8"));

  if (protectedPaths.length > 0) {
    git(
      [
        `--git-dir=${path.join(trialDir, START_GIT)}`,
        `--work-tree=${copy}`,
        ...["restore", "--overlay", "--worktree", `--source=${base}`, "--", ...protectedPaths],
      ],
      copy,
      {},
    );
  }

  return base;
}
