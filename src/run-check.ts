import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isArray, isRecord, parseJson } from "./json.ts";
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

function decodeChecklist(file: string): Array<ChecklistItem> {
  const raw = parseJson(fs.readFileSync(file, "utf8"));

  if (!isArray(raw)) {
    throw new Error(`${file}: checklist must be an array`);
  }

  const items: Array<ChecklistItem> = [];

  for (const [i, entry] of raw.entries()) {
    if (!isRecord(entry)) {
      throw new Error(`${file}: checklist[${i}] must be an object`);
    }

    const name = entry.name;
    const maxScore = entry.max_score;

    if (typeof name !== "string" || typeof maxScore !== "number") {
      throw new Error(`${file}: checklist[${i}] needs a name and max_score`);
    }

    const run = entry.run;

    if (run !== undefined && typeof run !== "string") {
      throw new Error(`${file}: checklist[${i}].run must be a string`);
    }

    const description = entry.description;

    if (description !== undefined && typeof description !== "string") {
      throw new Error(`${file}: checklist[${i}].description must be a string`);
    }

    const required = entry.required;

    if (required !== undefined && typeof required !== "boolean") {
      throw new Error(`${file}: checklist[${i}].required must be true or false`);
    }

    const files = entry.protected;
    let protectedPaths: Array<string> | undefined;

    if (files !== undefined) {
      if (!isArray(files)) {
        throw new Error(`${file}: checklist[${i}].protected must be an array`);
      }

      const paths: Array<string> = [];

      for (const file of files) {
        if (typeof file !== "string") {
          throw new Error(`${file}: checklist[${i}].protected must be an array of strings`);
        }

        paths.push(file);
      }

      protectedPaths = paths;
    }

    items.push({
      name,
      max_score: maxScore,
      ...(run === undefined ? {} : { run }),
      ...(description === undefined ? {} : { description }),
      ...(required === undefined ? {} : { required }),
      ...(protectedPaths === undefined ? {} : { protected: protectedPaths }),
    });
  }

  return items;
}

export default async function runCheck(_output: string, context: CheckContext): Promise<Grade> {
  const { checklist, index } = context.config;
  const items = decodeChecklist(checklist);
  const item = items[index];

  if (item === undefined) {
    throw new Error(`${checklist}: checklist[${index}] is missing`);
  }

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
