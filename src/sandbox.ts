import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isStringArray, parseJson } from "./json.ts";

export const SKIPPED_DIRS = new Set([".git", "node_modules", ".cache", ".npm", ".pnpm-store"]);

export const INSTALL_ROOT = ".opencode";
const INSTALLED = "installed.json";

const entriesIn = (workdir: string, dir: string): Array<{ name: string; isDir: boolean }> =>
  fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map((e) => ({
    name: path.relative(workdir, path.join(e.parentPath, e.name)),
    isDir: e.isDirectory(),
  }));

export function recordInstalled(workdir: string): Array<string> {
  const root = path.join(workdir, INSTALL_ROOT);

  const entries = fs.existsSync(root)
    ? [{ name: INSTALL_ROOT, isDir: true }, ...entriesIn(workdir, root)]
    : [];

  const names = entries.map(({ name }) => name);
  const record = path.join(path.dirname(workdir), INSTALLED);
  fs.writeFileSync(record, JSON.stringify(names), { mode: 0o600 });

  return entries.filter(({ isDir }) => !isDir).map(({ name }) => name);
}

// SAFETY: installed skills stay hidden from grading, so it sees the same files in every variant. Anything else in .opencode/ is the agent's work.
export function installedOnly(workdir: string): (file: string) => boolean {
  const record = path.join(path.dirname(workdir), INSTALLED);
  const names = parseJson(fs.readFileSync(record, "utf8"));

  if (!isStringArray(names)) {
    throw new Error(`${record}: installed files must be a list of strings`);
  }

  const installed = new Set(names);

  return (file) =>
    installed.has(path.relative(workdir, file)) &&
    (!fs.lstatSync(file).isDirectory() ||
      entriesIn(workdir, file).every(({ name }) => installed.has(name)));
}

export function isIsolated(): boolean {
  return (
    process.env.SKILLCHECK_ISOLATED === "1" &&
    (fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv")) &&
    process.getuid?.() === 0
  );
}

export interface UserIds {
  uid?: number;
  gid?: number;
}

export function agentIds(): UserIds {
  if (!isIsolated()) {
    return {};
  }

  const uid = Number(process.env.SKILLCHECK_AGENT_UID);
  const gid = Number(process.env.SKILLCHECK_AGENT_GID ?? process.env.SKILLCHECK_AGENT_UID);

  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid <= 0 || gid <= 0) {
    throw new Error("isolated run without SKILLCHECK_AGENT_UID: refusing to run the agent as root");
  }

  return { uid, gid };
}

export function giveToAgent(target: string): void {
  const { uid, gid } = agentIds();

  if (uid === undefined || gid === undefined) {
    return;
  }

  fs.lchownSync(target, uid, gid);

  if (fs.lstatSync(target).isDirectory()) {
    for (const entry of fs.readdirSync(target)) {
      giveToAgent(path.join(target, entry));
    }
  }
}

// SAFETY: the agent may pass through these directories but not list them, so it finds neither criteria nor manifests.
export function openToAgent(dir: string): void {
  if (isIsolated()) {
    fs.chmodSync(dir, 0o711);
  }
}

export function tempDir(): string {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "sc-"));
}

export function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}

const PASSED_ENV = [
  "PATH",
  "SHELL",
  "USER",
  "LOGNAME",
  "TERM",
  "TZ",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
];

// SAFETY: an allowlist, so the operator's own tokens and OPENCODE_* settings never reach a trial.
export function privateEnv(home: string, tmp: string): Record<string, string> {
  const passed = PASSED_ENV.flatMap((name) => {
    const value = process.env[name];

    return value === undefined ? [] : [[name, value] as const];
  });

  return {
    ...Object.fromEntries(passed),
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    TMPDIR: tmp,
  };
}

function processesIn(dirs: Array<string>, ids: UserIds): Array<number> {
  const [command, ...args] =
    process.platform === "linux"
      ? ["find", "/proc", "-maxdepth", "2", "-name", "cwd", "-printf", String.raw`p%h\nn%l\n`]
      : ["/usr/sbin/lsof", "-a", "-d", "cwd", "-u", os.userInfo().username, "-Fpn"];

  // SAFETY: root in a default container may not read another user's /proc entries, so the agent's own user looks.
  const listed = spawnSync(command, args, { encoding: "utf8", ...ids });
  const found: Array<number> = [];
  let pid = 0;

  for (const line of (listed.stdout ?? "").split("\n")) {
    const value = line.slice(1);

    if (line.startsWith("p")) {
      pid = Number(path.basename(value));
    } else if (
      line.startsWith("n") &&
      dirs.some((dir) => value === dir || value.startsWith(`${dir}${path.sep}`))
    ) {
      found.push(pid);
    }
  }

  return found;
}

export function kill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

// SAFETY: a backgrounded command leaves the process group and the parent chain; its working directory still names the trial.
export function killIn(dirs: Array<string>, ids: UserIds): void {
  for (let round = 0; dirs.length > 0 && round < 5; round++) {
    const found = processesIn(dirs, ids);

    if (found.length === 0) {
      break;
    }

    found.forEach(kill);
  }
}

const agents = new Set<Promise<void>>();
const checks = new Set<Promise<void>>();

async function takeTurn<T>(
  own: Set<Promise<void>>,
  others: Array<Set<Promise<void>>>,
  work: () => Promise<T>,
): Promise<T> {
  const busy = () => others.flatMap((set) => [...set]);

  while (busy().length > 0) {
    await Promise.race(busy());
  }

  const result = work();

  const done = result.then(
    () => undefined,
    () => undefined,
  );

  own.add(done);

  try {
    return await result;
  } finally {
    own.delete(done);
  }
}

// SAFETY: trials share one user, so no agent may be running while a hidden check is: it could read the command or its files.
export const agentTurn = <T>(work: () => Promise<T>): Promise<T> =>
  takeTurn(agents, [checks], work);

export const checkTurn = <T>(work: () => Promise<T>): Promise<T> =>
  takeTurn(checks, [agents, checks], work);
