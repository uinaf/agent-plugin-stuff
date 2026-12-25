import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { restoreStart } from "./repository.ts";
import {
  agentIds,
  checkTurn,
  giveToAgent,
  killIn,
  privateEnv,
  removeDir,
  tempDir,
} from "./sandbox.ts";
import type { ChecklistItem } from "./scenario.ts";
import { copyTurn } from "./turn.ts";

interface CheckContext {
  vars: { workdir: string };
  config: { checklist: string; index: number };
}

interface Grade {
  pass: boolean;
  score: number;
  reason: string;
  metadata?: { graderError: true };
}

const CHECK_TIMEOUT_MS = 2 * 60_000;

// SAFETY: each command gets its own copy, so it cannot change what the judge or the next command sees. Installed skills stay out, so a search finds the same files in every variant.
function copyFinished(workdir: string, copy: string): void {
  fs.cpSync(workdir, copy, {
    recursive: true,
    verbatimSymlinks: true,
    mode: fs.constants.COPYFILE_FICLONE,
    filter: (src) => {
      const stat = fs.lstatSync(src);

      return (
        src !== path.join(workdir, ".opencode") &&
        (stat.isFile() || stat.isDirectory() || stat.isSymbolicLink())
      );
    },
  });
}

function runCommand(command: string, dir: string, env: Record<string, string>): Promise<string> {
  const ids = agentIds();

  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", command], {
      cwd: path.join(dir, "workdir"),
      env: { ...privateEnv(path.join(dir, "home"), path.join(dir, "tmp")), ...env },
      stdio: "ignore",
      ...ids,
    });

    let late = false;

    const timer = setTimeout(() => {
      late = true;
      child.kill("SIGKILL");
    }, CHECK_TIMEOUT_MS);

    child.on("error", reject);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      killIn([dir], ids);
      resolve(late ? `timed out after ${CHECK_TIMEOUT_MS / 1000} s` : `exit ${code ?? signal}`);
    });
  });
}

async function runItem(item: ChecklistItem, command: string, workdir: string): Promise<Grade> {
  const dir = tempDir();

  try {
    const copy = path.join(dir, "workdir");
    copyFinished(workdir, copy);
    const base = restoreStart(workdir, copy, item.protected ?? []);
    const turn = copyTurn(path.dirname(workdir), dir);
    fs.mkdirSync(path.join(dir, "home"));
    fs.mkdirSync(path.join(dir, "tmp"));
    giveToAgent(dir);

    const outcome = await runCommand(command, dir, {
      ...turn,
      ...(base === undefined ? {} : { BASE: base }),
    });

    const pass = outcome === "exit 0";

    return { pass, score: pass ? 1 : 0, reason: `${item.name}: ${outcome}` };
  } finally {
    removeDir(dir);
  }
}

export default async function runCheck(_output: string, context: CheckContext): Promise<Grade> {
  const { checklist, index } = context.config;
  const items: Array<ChecklistItem> = JSON.parse(fs.readFileSync(checklist, "utf8"));
  const item = items[index];

  try {
    return await checkTurn(() => runItem(item, item.run ?? "exit 1", context.vars.workdir));
  } catch (error) {
    return {
      pass: false,
      score: 0,
      reason: `${item.name}: ${error instanceof Error ? error.message : String(error)}`,
      metadata: { graderError: true },
    };
  }
}
