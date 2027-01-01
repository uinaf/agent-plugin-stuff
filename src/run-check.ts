import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isArray, isRecord, isStringArray, parseJson } from "./json.ts";
import { restoreStart } from "./repository.ts";
import {
  agentIds,
  checkTurn,
  giveToAgent,
  installedOnly,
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

// SAFETY: each command gets its own copy, so it cannot change what the judge or the next command sees.
function copyFinished(workdir: string, copy: string): void {
  const isInstalled = installedOnly(workdir);

  fs.cpSync(workdir, copy, {
    recursive: true,
    verbatimSymlinks: true,
    mode: fs.constants.COPYFILE_FICLONE,
    filter: (src) => {
      const stat = fs.lstatSync(src);

      return !isInstalled(src) && (stat.isFile() || stat.isDirectory() || stat.isSymbolicLink());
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

function isChecklistItem(value: unknown): value is ChecklistItem {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.max_score === "number" &&
    (value.run === undefined || typeof value.run === "string") &&
    (value.description === undefined || typeof value.description === "string") &&
    (value.required === undefined || typeof value.required === "boolean") &&
    (value.protected === undefined || isStringArray(value.protected))
  );
}

function decodeChecklist(file: string): Array<ChecklistItem> {
  const raw = parseJson(fs.readFileSync(file, "utf8"));

  if (!isArray(raw) || !raw.every(isChecklistItem)) {
    throw new Error(`${file}: invalid checklist`);
  }

  return raw;
}

export default async function runCheck(_output: string, context: CheckContext): Promise<Grade> {
  const { checklist, index } = context.config;
  const items = decodeChecklist(checklist);
  const item = items[index];

  try {
    if (item === undefined) {
      throw new Error(`checklist[${index}] is missing`);
    }

    return await checkTurn(() => runItem(item, item.run ?? "exit 1", context.vars.workdir));
  } catch (error) {
    return {
      pass: false,
      score: 0,
      reason: `${item?.name ?? checklist}: ${error instanceof Error ? error.message : String(error)}`,
      metadata: { graderError: true },
    };
  }
}
