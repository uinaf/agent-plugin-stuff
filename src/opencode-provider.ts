import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentIds, giveToAgent, isIsolated } from "./scenario.ts";

export interface OpencodeOptions {
  role: "agent" | "judge";
  model: string;
  config: string;
  dir: string;
  timeout_ms?: number;
}

export interface ToolCall {
  name: string;
  input: unknown;
  output?: string;
  is_error: boolean;
}

export interface Usage {
  steps: number;
  first_step_input: number;
  peak_step_input: number;
  fresh_input: number;
  cache_write: number;
  cache_read: number;
  output: number;
}

interface Response {
  output?: string;
  error?: string;
  cost?: number;
  tokenUsage?: { prompt: number; completion: number; total: number; cached: number };
  metadata?: { toolCalls: Array<ToolCall>; usage: Usage };
}

interface ProviderConfig {
  providers: Record<string, Record<string, unknown>>;
  env: Record<string, string>;
  secrets: Array<string>;
}

const TIMEOUT_MS = { agent: 15 * 60_000, judge: 5 * 60_000 };
const STDERR_CAP = 4000;
const MIN_SECRET = 8;

const PERMISSIONS = {
  agent: [
    { action: "*", resource: "*", effect: "allow" },
    { action: "question", resource: "*", effect: "deny" },
  ],
  judge: [{ action: "*", resource: "*", effect: "deny" }],
};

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

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function attempt(action: () => void): boolean {
  try {
    action();

    return true;
  } catch {
    return false;
  }
}

export function loadProvider(file: string, model: string): ProviderConfig {
  const source = fs.readFileSync(file, "utf8");
  let parsed: unknown;

  try {
    parsed = JSON.parse(source);
  } catch (error) {
    // SAFETY: JSON.parse quotes the source in its message, which could print a key.
    throw new Error(`${file} is not valid JSON; comments and trailing commas are not supported`, {
      cause: error,
    });
  }

  if (!record(parsed) || !record(parsed.providers)) {
    throw new Error(`${file} must be a JSON object with "providers"`);
  }

  const extra = Object.keys(parsed).filter((key) => key !== "$schema" && key !== "providers");

  if (extra.length > 0) {
    throw new Error(
      `${file} may hold only "$schema" and "providers", got ${extra.join(", ")}; other keys can bring rules, skills or MCP servers into the run`,
    );
  }

  const id = model.slice(0, model.indexOf("/"));
  const entry = parsed.providers[id];

  if (!record(entry)) {
    throw new Error(`${file} has no provider "${id}" for ${model}`);
  }

  const env: Record<string, string> = {};
  const secrets: Array<string> = [];

  const resolve = (value: string): string =>
    value.replaceAll(/\{(env|file):([^}]+)\}/g, (reference, kind: string, name: string) => {
      const target = path.resolve(path.dirname(file), name.replace(/^~(?=\/)/, os.homedir()));

      const found =
        kind === "env" ? (process.env[name] ?? "") : fs.readFileSync(target, "utf8").trim();

      if (found === "") {
        throw new Error(
          `${file} needs ${kind === "env" ? `the environment variable ${name}` : target}, which is empty or not set`,
        );
      }

      secrets.push(found);

      if (kind === "env") {
        env[name] = found;

        return reference;
      }

      // SAFETY: the agent's user may not be allowed to read the operator's key file, and its HOME moves "~".
      const variable = `SKILLCHECK_KEY_${secrets.length}`;
      env[variable] = found;

      return `{env:${variable}}`;
    });

  const provider: Record<string, unknown> = JSON.parse(
    JSON.stringify(entry),
    (key, value: unknown) => {
      if (typeof value !== "string") {
        return value;
      }

      if (key === "apiKey" && !/\{(?:env|file):[^}]+\}/.test(value)) {
        throw new Error(`${file}: apiKey must be {env:NAME} or {file:PATH}`);
      }

      return resolve(value);
    },
  );

  return { providers: { [id]: provider }, env, secrets };
}

function writeHome(
  home: string,
  providers: ProviderConfig["providers"],
  role: OpencodeOptions["role"],
): void {
  const dir = path.join(home, ".config", "opencode");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(dir, "opencode.json"),
    JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      providers,
      permissions: PERMISSIONS[role],
      websearch: { provider: "random" },
    }),
    { mode: 0o600 },
  );
}

// SAFETY: an allowlist, so the operator's own tokens and OPENCODE_* settings never reach a trial.
function privateEnv(
  home: string,
  tmp: string,
  references: Record<string, string>,
): Record<string, string> {
  const passed = PASSED_ENV.flatMap((name) => {
    const value = process.env[name];

    return value === undefined ? [] : [[name, value] as const];
  });

  return {
    ...references,
    ...Object.fromEntries(passed),
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    TMPDIR: tmp,
  };
}

const runArgs = (model: string): Array<string> => [
  "run",
  "--standalone",
  "--format",
  "json",
  "--title",
  "skillcheck",
  "--model",
  model,
];

function probe(
  args: Array<string>,
  providers: ProviderConfig["providers"],
): { stdout: string; stderr: string } {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "sc-"));

  try {
    writeHome(dir, providers, "judge");

    const result = spawnSync("opencode", args, {
      cwd: dir,
      encoding: "utf8",
      env: privateEnv(dir, dir, {}),
      input: "x",
      killSignal: "SIGKILL",
      timeout: 60_000,
    });

    return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

export function opencodeVersion(): string | undefined {
  return probe(["--version"], {}).stdout.match(/\d+\.\d+\.\d+\S*/)?.[0];
}

// SAFETY: every endpoint is unusable and no key is passed, so OpenCode resolves the model and variant without a model call.
export function assertModel(flag: string, file: string, model: string): void {
  const unusable: Record<string, string> = { baseURL: "http://[", apiKey: "none" };

  const offline: ProviderConfig["providers"] = JSON.parse(
    JSON.stringify(loadProvider(file, model).providers),
    (key, value: unknown) => unusable[key] ?? value,
  );

  for (const entry of Object.values(offline)) {
    entry.settings = { ...(record(entry.settings) ? entry.settings : {}), ...unusable };
  }

  const { stdout, stderr } = probe(runArgs(model), offline);

  const failure = stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line): unknown => JSON.parse(line))
    .find((event) => record(event) && event.type === "error");

  if (!record(failure) || !record(failure.error)) {
    throw new Error(
      `${flag} ${model}: opencode did not start: ${stderr.trim() || "no diagnostics"}`,
    );
  }

  if (failure.error.type === "provider.no-route") {
    throw new Error(`${flag} ${model}: ${String(failure.error.message)} (${file})`);
  }
}

function processesIn(dirs: Array<string>, ids: { uid?: number; gid?: number }): Array<number> {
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

function chatText(prompt: string): string {
  let parsed: unknown;

  try {
    parsed = JSON.parse(prompt);
  } catch {
    return prompt;
  }

  const contents = Array.isArray(parsed)
    ? parsed.map((message: unknown) => (record(message) ? message.content : undefined))
    : [];

  return contents.length > 0 && contents.every((content) => typeof content === "string")
    ? contents.join("\n\n")
    : prompt;
}

function string(value: unknown, name: string): string {
  if (typeof value !== "string") {
    throw new Error(`${name} is not a string`);
  }

  return value;
}

function count(value: unknown, name: string): number {
  if (value === undefined) {
    return 0;
  }

  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${name} is not a count`);
  }

  return value;
}

class Transcript {
  output = "";
  failure: string | undefined;
  finish: string | undefined;
  cost = 0;
  usage: Usage = {
    steps: 0,
    first_step_input: 0,
    peak_step_input: 0,
    fresh_input: 0,
    cache_write: 0,
    cache_read: 0,
    output: 0,
  };
  toolCalls: Array<ToolCall> = [];
  private message: string | undefined;

  consume(line: string): void {
    const event: unknown = JSON.parse(line);

    if (!record(event)) {
      throw new Error("event is not an object");
    }

    const type = string(event.type, "event type");
    const part = record(event.part) ? event.part : {};

    if (type === "text") {
      const message = string(part.messageID, "text message");
      const continues = message === this.message || this.finish === "length";
      this.output = (continues ? this.output : "") + string(part.text, "text");
      this.message = message;
    } else if (type === "tool_use") {
      const state = record(part.state) ? part.state : {};
      const status = string(state.status, "tool status");
      this.toolCalls.push({
        name: string(part.tool, "tool name"),
        input: state.input,
        ...(typeof state.output === "string" ? { output: state.output } : {}),
        is_error: status !== "completed",
      });
    } else if (type === "step_finish") {
      const tokens = record(part.tokens) ? part.tokens : {};
      const cache = record(tokens.cache) ? tokens.cache : {};
      const fresh = count(tokens.input, "input tokens");
      const written = count(cache.write, "cache writes");
      const cached = count(cache.read, "cache reads");
      const input = fresh + written + cached;
      const usage = this.usage;

      this.finish = string(part.reason, "finish reason");
      this.cost += count(part.cost, "cost");
      usage.first_step_input = usage.steps === 0 ? input : usage.first_step_input;
      usage.peak_step_input = Math.max(usage.peak_step_input, input);
      usage.steps += 1;
      usage.fresh_input += fresh;
      usage.cache_write += written;
      usage.cache_read += cached;
      usage.output +=
        count(tokens.output, "output tokens") + count(tokens.reasoning, "reasoning tokens");
    } else if (type === "error") {
      const error = record(event.error) ? event.error : {};
      this.failure = String(error.message ?? error.type ?? "unknown error");
    }
  }
}

export default class OpencodeProvider {
  private readonly config: OpencodeOptions;

  constructor(options: { config?: OpencodeOptions }) {
    if (!options.config?.model || !options.config.config || !options.config.dir) {
      throw new Error("opencode provider requires role, model, config and dir");
    }

    this.config = options.config;
  }

  id(): string {
    return `opencode:${this.config.model}`;
  }

  async callApi(
    prompt: string,
    _context?: unknown,
    callOptions?: { abortSignal?: AbortSignal },
  ): Promise<Response> {
    const { role, model, config, dir, timeout_ms: timeout = TIMEOUT_MS[role] } = this.config;
    const isAgent = role === "agent";
    let provider: ProviderConfig;

    try {
      provider = loadProvider(config, model);
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }

    const base = isAgent ? dir : fs.mkdtempSync(path.join(dir, "call-"));
    // SAFETY: OpenCode tells the agent to work in $TMPDIR/opencode, so a shared one would expose the operator's files. It stays outside the run directory because longer paths break Unix sockets on macOS.
    const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "sc-"));
    const home = path.join(base, "home");
    const workdir = path.join(base, "workdir");

    try {
      writeHome(home, provider.providers, role);
      fs.mkdirSync(workdir, { recursive: true });

      if (isAgent && isIsolated()) {
        giveToAgent(home);
        giveToAgent(tmp);
      }

      return await this.run({
        env: privateEnv(home, tmp, provider.env),
        prompt: isAgent ? prompt : chatText(prompt),
        roots: isAgent ? [base, tmp] : [],
        secrets: provider.secrets,
        signal: callOptions?.abortSignal,
        timeout,
        workdir,
      });
    } finally {
      for (const used of isAgent ? [tmp] : [tmp, base]) {
        fs.rmSync(used, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  }

  private run(call: {
    env: Record<string, string>;
    prompt: string;
    roots: Array<string>;
    secrets: Array<string>;
    signal: AbortSignal | undefined;
    timeout: number;
    workdir: string;
  }): Promise<Response> {
    const { env, prompt, roots, signal, timeout, workdir } = call;

    const secrets = call.secrets.flatMap((secret) =>
      secret.length >= MIN_SECRET ? [JSON.stringify(secret).slice(1, -1), secret] : [],
    );

    // SAFETY: the agent can print its own environment, and promptfoo stores what this returns.
    const redact = (text: string): string =>
      secrets.reduce((clean, secret) => clean.replaceAll(secret, "[redacted]"), text);

    // SAFETY: the agent runs unprivileged so it cannot read the criteria; a failed switch fails the spawn.
    const ids = this.config.role === "agent" && isIsolated() ? agentIds() : {};

    return new Promise((resolve) => {
      const child = spawn("opencode", runArgs(this.config.model), {
        cwd: workdir,
        detached: true,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        ...ids,
      });

      const transcript = new Transcript();
      let stdout = "";
      let stderr = "";
      let stopped: string | undefined;

      // SAFETY: a command the agent backgrounds leaves the process group and the parent chain; its working directory still names the trial.
      const killTree = (): void => {
        const pid = child.pid;

        if (pid !== undefined) {
          attempt(() => process.kill(-pid, "SIGKILL"));
        }

        for (let round = 0; roots.length > 0 && round < 5; round++) {
          const found = processesIn(roots, ids);

          if (found.length === 0) {
            break;
          }

          for (const stray of found) {
            attempt(() => process.kill(stray, "SIGKILL"));
          }
        }
      };

      const stop = (reason: string): void => {
        stopped ??= reason;
        killTree();
        child.stdout.destroy();
        child.stderr.destroy();
      };

      const consume = (line: string): void => {
        if (stopped !== undefined || !line.trim()) {
          return;
        }

        try {
          transcript.consume(redact(line));
        } catch (error) {
          stop(
            `opencode emitted an invalid event: ${error instanceof SyntaxError ? "not JSON" : String(error)}`,
          );
        }
      };

      child.stdin.on("error", () => undefined);
      child.stdin.end(prompt);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        const lines = (stdout + chunk).split("\n");
        stdout = lines.pop() ?? "";
        lines.forEach(consume);
      });
      child.stderr.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-STDERR_CAP);
      });
      child.on("error", (cause) => {
        stopped ??= `opencode could not start: ${cause.message}`;
      });

      const timer = setTimeout(() => stop(`opencode timed out after ${timeout}ms`), timeout);
      const abort = (): void => stop("opencode run aborted");
      signal?.addEventListener("abort", abort, { once: true });

      if (signal?.aborted) {
        abort();
      }

      child.on("exit", killTree);
      child.on("close", (code, exitSignal) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        consume(stdout);

        const error =
          stopped ??
          (transcript.failure === undefined ? undefined : `opencode: ${transcript.failure}`) ??
          (code === 0
            ? undefined
            : `opencode exited ${exitSignal ?? code}: ${redact(stderr.trim()) || "no diagnostics"}`) ??
          (transcript.finish === undefined || transcript.finish === "tool-calls"
            ? `opencode ended on ${transcript.finish ?? "no finished step"}`
            : undefined);

        const { output, cost, usage, toolCalls } = transcript;
        const input = usage.fresh_input + usage.cache_write + usage.cache_read;

        resolve(
          error === undefined
            ? {
                output,
                cost,
                tokenUsage: {
                  prompt: input,
                  completion: usage.output,
                  total: input + usage.output,
                  cached: usage.cache_read,
                },
                metadata: { toolCalls, usage },
              }
            : { error },
        );
      });
    });
  }
}
