import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, test, vi } from "vite-plus/test";
import OpencodeProvider, {
  assertModel,
  loadProvider,
  opencodeVersion,
} from "../src/opencode-provider.ts";
import type { OpencodeOptions } from "../src/opencode-provider.ts";
import { AGENT, fakeOpencode, JUDGE, KEY, providerConfig } from "./opencode.ts";

let dir: string;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-opencode-")));
  vi.stubEnv("SKILLCHECK_TEST_KEY", KEY);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

function call(
  body: string,
  options: Partial<OpencodeOptions> = {},
  prompt = "task",
  signal?: AbortSignal,
) {
  vi.stubEnv("PATH", fakeOpencode(dir, body));
  const trial = path.join(dir, "trial");
  fs.mkdirSync(path.join(trial, "workdir"), { recursive: true });

  return new OpencodeProvider({
    config: { role: "agent", model: AGENT, config: providerConfig(dir), dir: trial, ...options },
  }).callApi(prompt, undefined, signal === undefined ? undefined : { abortSignal: signal });
}

const seenBy = (body = "") =>
  `fs.writeFileSync(${JSON.stringify(path.join(dir, "seen.json"))}, JSON.stringify({ args, config, cwd: process.cwd(), entries: fs.readdirSync("."), env: process.env, prompt }));${body}finish();`;

interface Seen {
  args: Array<string>;
  config: { providers: object; permissions: Array<object> };
  cwd: string;
  entries: Array<string>;
  env: Record<string, string>;
  prompt: string;
}

const seen = (): Seen => JSON.parse(fs.readFileSync(path.join(dir, "seen.json"), "utf8"));

test("agent: a private home holds the named provider and nothing of the operator's", async () => {
  vi.stubEnv("GITHUB_TOKEN", "operator-token");
  vi.stubEnv("OPENCODE_CONFIG", "/operator/opencode.json");
  vi.stubEnv("XDG_DATA_HOME", "/operator/data");
  const prompt = "--help\nis the first line of this task";
  const result = await call(seenBy(), {}, prompt);
  assert.equal(result.error, undefined);

  const { args, config, cwd, env, prompt: received } = seen();
  const trial = path.join(dir, "trial");
  assert.equal(received, prompt, "the prompt arrives on stdin, whatever it starts with");
  assert.deepEqual(args.slice(0, 4), ["run", "--standalone", "--format", "json"]);
  assert.equal(args[args.indexOf("--model") + 1], AGENT, "the variant goes with the model");
  assert.equal(cwd, path.join(trial, "workdir"));
  assert.deepEqual(Object.keys(config.providers), ["mock"]);
  assert.deepEqual(config.permissions, [
    { action: "*", resource: "*", effect: "allow" },
    { action: "question", resource: "*", effect: "deny" },
  ]);
  assert.doesNotMatch(JSON.stringify(config), new RegExp(KEY));

  for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
    assert.ok(env[name].startsWith(path.join(trial, "home")), name);
  }

  assert.equal(env.SKILLCHECK_TEST_KEY, KEY);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.OPENCODE_CONFIG, undefined);
  assert.notEqual(env.TMPDIR, os.tmpdir());
  assert.equal(fs.existsSync(env.TMPDIR), false, "the private temp dir is removed");
});

test("agent: its own opencode calls leave the trial's session database alone", async () => {
  const body = `
if (args[0] === "nested") {
  console.log(JSON.stringify({ args, data: process.env.XDG_DATA_HOME, state: process.env.XDG_STATE_HOME, config: process.env.XDG_CONFIG_HOME }));
  process.exit();
}
const { spawnSync } = require("node:child_process");
const nested = spawnSync("opencode", ["nested", "two words"], { encoding: "utf8", input: "" });
text(JSON.stringify({ nested: JSON.parse(nested.stdout), data: process.env.XDG_DATA_HOME, state: process.env.XDG_STATE_HOME, config: process.env.XDG_CONFIG_HOME }));
finish();`;

  const { error, output } = await call(body);
  assert.equal(error, undefined);
  const { nested, data, state, config } = JSON.parse(output ?? "");
  assert.deepEqual(nested.args, ["nested", "two words"]);
  assert.notEqual(nested.data, data);
  assert.notEqual(nested.state, state);
  assert.equal(nested.config, config, "it sees the same models and permissions");
});

test("opencode is the first executable on PATH, by absolute path", async () => {
  const real = fakeOpencode(dir, "text(process.argv[1]);finish();");
  const blocked = path.join(dir, "blocked");
  fs.mkdirSync(blocked);
  fs.writeFileSync(path.join(blocked, "opencode"), "", { mode: 0o644 });
  const relative = path.relative(process.cwd(), path.join(dir, "bin"));
  const trial = path.join(dir, "trial");
  fs.mkdirSync(path.join(trial, "workdir"), { recursive: true });
  vi.stubEnv("PATH", [blocked, relative, real].join(path.delimiter));

  const { error, output } = await new OpencodeProvider({
    config: { role: "agent", model: AGENT, config: providerConfig(dir), dir: trial },
  }).callApi("task");

  assert.equal(error, undefined);
  assert.equal(fs.realpathSync(output ?? ""), fs.realpathSync(path.join(dir, "bin", "opencode")));
});

test("judge: an empty directory, no tools, plain text, and nothing left behind", async () => {
  const chat = JSON.stringify([
    { role: "system", content: "You grade." },
    { role: "user", content: "<Output>done</Output>" },
  ]);

  const result = await call(seenBy("text('verdict');"), { role: "judge", model: JUDGE }, chat);
  assert.equal(result.output, "verdict");
  const { config, cwd, entries, env, prompt } = seen();
  assert.deepEqual(config.permissions, [{ action: "*", resource: "*", effect: "deny" }]);
  assert.deepEqual(entries, []);
  assert.equal(prompt, "You grade.\n\n<Output>done</Output>");
  assert.equal(fs.existsSync(cwd), false);
  assert.equal(fs.existsSync(env.HOME), false);
});

test("a key file reaches OpenCode by value, so a private HOME or user cannot break it", async () => {
  const config = providerConfig(dir);
  fs.writeFileSync(path.join(dir, "key"), `${KEY}\n`);
  fs.writeFileSync(
    config,
    fs.readFileSync(config, "utf8").replace("{env:SKILLCHECK_TEST_KEY}", "{file:./key}"),
  );
  const { env, providers } = loadProvider(config, AGENT);
  const settings = providers.mock.settings as { apiKey: string };
  assert.equal(env[settings.apiKey.slice("{env:".length, -1)], KEY);
});

const provider = (apiKey: string) => ({ mock: { settings: { apiKey }, models: {} } });

test("the provider config refuses what could leak or change a run", () => {
  const file = path.join(dir, "bad.json");

  for (const [content, message] of [
    [{ providers: provider("{env:SKILLCHECK_TEST_KEY}"), instructions: ["x"] }, /got instructions/],
    [{ providers: provider("{env:SKILLCHECK_TEST_KEY}"), mcp: {}, skills: {} }, /got mcp, skills/],
    [{ $schema: "x" }, /must be a JSON object with "providers"/],
    [{ providers: { elsewhere: {} } }, /has no provider "mock" for mock\/agent-model#high/],
    [{ providers: provider(KEY) }, /apiKey must be \{env:NAME\} or \{file:PATH\}/],
    [{ providers: provider("{env:SKILLCHECK_TEST_UNSET}") }, /SKILLCHECK_TEST_UNSET.*not set/],
  ] as const) {
    fs.writeFileSync(file, JSON.stringify(content));
    assert.throws(() => loadProvider(file, AGENT), message);
  }

  fs.writeFileSync(file, `{"providers": {"mock": {"settings": {"apiKey": ${KEY}}}}}`);
  assert.throws(
    () => loadProvider(file, AGENT),
    (error: Error) => /not valid JSON/.test(error.message) && !error.message.includes(KEY),
  );
});

test("assertModel: an unknown variant fails without a usable endpoint or the key", () => {
  const log = path.join(dir, "probe.jsonl");
  vi.stubEnv("PATH", fakeOpencode(dir));
  const bin = path.join(dir, "bin", "opencode");
  fs.writeFileSync(
    bin,
    fs
      .readFileSync(bin, "utf8")
      .replace(
        "const emit",
        `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ config, env: process.env }) + "\\n");\nconst emit`,
      ),
  );
  const file = providerConfig(dir);
  assert.doesNotThrow(() => assertModel("--agent", file, AGENT));
  assert.throws(
    () => assertModel("--judge", file, "mock/judge-model#nope"),
    /^Error: --judge mock\/judge-model#nope: Variant unavailable for mock\/judge-model: nope/,
  );
  const probes = fs.readFileSync(log, "utf8");
  assert.equal(probes.trim().split("\n").length, 2);
  assert.equal(probes.includes(KEY), false);
  assert.equal(probes.includes("127.0.0.1:9"), false);
});

test("opencodeVersion: read from the command, undefined when it is absent", () => {
  vi.stubEnv("PATH", fakeOpencode(dir));
  assert.equal(opencodeVersion(), "2.99.99");
  vi.stubEnv("PATH", path.join(dir, "empty"));
  assert.equal(opencodeVersion(), undefined);
});

test("a run reports its answer, tool calls, cost and context use", async () => {
  const { latencyMs, ...result } = await call(`
    text("I will read the skill.", "m1");
    tool("skill", { id: "demo" }, "body");
    tool("shell", { command: "false" }, "denied", "error");
    tool("shell", { command: "npm test" }, "1 failed", "completed", 1);
    finish("tool-calls", { input: 100, output: 10, reasoning: 5, cache: { read: 0, write: 900 } }, 0.25);
    text("Rewrote ", "m2");
    text("the note.", "m2");
    finish("stop", { input: 20, output: 30, cache: { read: 1000, write: 80 } }, 0.5);
  `);

  assert.ok(latencyMs !== undefined && latencyMs > 0);
  assert.deepEqual(result, {
    output: "Rewrote the note.",
    cost: 0.75,
    tokenUsage: { prompt: 2100, completion: 45, total: 2145, cached: 1000 },
    metadata: {
      toolCalls: [
        { name: "skill", input: { id: "demo" }, output: "body", is_error: false },
        { name: "shell", input: { command: "false" }, output: "denied", is_error: true },
        {
          name: "shell",
          input: { command: "npm test" },
          output: "1 failed",
          exit: 1,
          is_error: false,
        },
      ],
      skills: ["demo"],
      usage: {
        steps: 2,
        first_step_input: 1000,
        peak_step_input: 1100,
        fresh_input: 120,
        cache_write: 980,
        cache_read: 1000,
        output: 45,
      },
    },
  });
});

test("a scenario's bin/ comes first for the agent, and the run itself stays real", async () => {
  const bin = path.join(dir, "trial", "bin");
  fs.mkdirSync(bin, { recursive: true });

  for (const name of ["gh", "opencode"]) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "fake ${name} $*"\n`, { mode: 0o755 });
  }

  const instructions = [path.join(dir, "b.md"), path.join(dir, "a.md")];

  const { output } = await call(
    `const { execSync } = require("node:child_process");
text(execSync("gh pr view; opencode run").toString() + JSON.stringify(config.instructions));finish();`,
    { bin, instructions },
  );

  assert.equal(output, `fake gh pr view\nfake opencode run\n${JSON.stringify(instructions)}`);
});

test("the reply and the calls are kept for checks, out of the agent's reach", async () => {
  await call(
    `tool("shell", { command: "echo " + process.env.SKILLCHECK_TEST_KEY }, "x", "completed", 3);
tool("read", { path: "nope" }, undefined, "error");
text("Done, ${String.raw`\n`}twice.");finish();`,
  );

  const kept = ["reply.txt", "calls.jsonl"].map((file) => path.join(dir, "trial", file));
  const [reply, calls] = kept.map((file) => fs.readFileSync(file, "utf8"));
  assert.equal(reply, "Done, \ntwice.");
  assert.equal(
    calls,
    `{"tool":"shell","input":{"command":"echo [redacted]"},"status":"completed","exit":3}
{"tool":"read","input":{"path":"nope"},"status":"error"}
`,
  );

  for (const file of kept) {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, file);
  }
});

test("an answer cut at the output limit continues in the next message", async () => {
  const result = await call(
    'text("first half, ", "m1"); finish("length"); text("second half", "m2"); finish();',
  );

  assert.equal(result.output, "first half, second half");
});

test("a key the agent prints is redacted from every recorded field", async () => {
  const printed = await call(
    'const key = process.env.SKILLCHECK_TEST_KEY; tool("shell", { command: key }, "key=" + key); text(key); finish();',
  );

  assert.equal(printed.output, "[redacted]");
  assert.doesNotMatch(JSON.stringify(printed), new RegExp(KEY));

  const failed = await call(
    "console.error('bad key ' + process.env.SKILLCHECK_TEST_KEY); process.exitCode = 3;",
  );

  assert.deepEqual(failed, { error: "opencode exited 3: bad key [redacted]" });
});

for (const [name, body, error] of [
  [
    "an error event",
    'text("partial"); finish(); emit({ type: "error", error: { type: "provider.auth", message: "bad key" } });',
    /^opencode: bad key$/,
  ],
  ["a failed exit", 'text("x"); finish(); process.exitCode = 1;', /^opencode exited 1: no diag/],
  ["no finished step", 'text("x");', /^opencode ended on no finished step$/],
  ["an unanswered tool call", 'finish("tool-calls");', /^opencode ended on tool-calls$/],
  ["a line that is not JSON", 'console.log("oops"); finish();', /invalid event: not JSON/],
] as const) {
  test(`${name} is an error, never an answer`, async () => {
    const result = await call(body);
    assert.match(result.error ?? "", error);
    assert.equal(result.output, undefined);
  });
}

for (const event of [
  null,
  [],
  "text",
  {},
  { type: "text", part: { messageID: "m1", text: 42 } },
  { type: "text", part: { text: "x" } },
  { type: "tool_use", part: { tool: "read", state: {} } },
  { type: "tool_use", part: { state: { status: "completed" } } },
  { type: "step_finish", part: { tokens: {} } },
  { type: "step_finish", part: { reason: "stop", tokens: { input: "120" } } },
  { type: "step_finish", part: { reason: "stop", tokens: {}, cost: -1 } },
]) {
  test(`malformed event ${JSON.stringify(event)} fails the run`, async () => {
    const result = await call(`emit(${JSON.stringify(event)}); finish();`);
    assert.match(result.error ?? "", /^opencode emitted an invalid event: /);
  });
}

test("a multibyte character split across stdout chunks survives", async () => {
  const line = JSON.stringify({ type: "text", part: { messageID: "m1", text: "café ☕" } }) + "\n";
  const split = Buffer.from(line).indexOf(Buffer.from("☕")) + 1;

  const result = await call(
    `const bytes = Buffer.from(${JSON.stringify(line)});
     process.stdout.write(bytes.subarray(0, ${split}));
     setTimeout(() => { process.stdout.write(bytes.subarray(${split})); finish(); }, 100);`,
  );

  assert.equal(result.output, "café ☕");
});

const helper = (stdio: string, detached: boolean) =>
  `const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "${stdio}", detached: ${detached} });
   fs.writeFileSync(${JSON.stringify(path.join(dir, "helper.pid"))}, String(child.pid));
   child.unref();`;

async function helperIsGone(): Promise<boolean> {
  const pid = Number(fs.readFileSync(path.join(dir, "helper.pid"), "utf8"));

  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }

    await sleep(25);
  }

  process.kill(pid, "SIGKILL");

  return false;
}

for (const [stdio, detached] of [
  ["ignore", false],
  ["inherit", false],
  ["ignore", true],
  ["inherit", true],
] as const) {
  test(`a finished run stops a helper with ${stdio} stdio, detached: ${detached}`, async () => {
    const result = await call(`${helper(stdio, detached)} finish();`, { timeout_ms: 10_000 });
    assert.equal(result.error, undefined);
    assert.equal(await helperIsGone(), true);
  });
}

test("a server left running ends the run after its answer and keeps the result", async () => {
  const { latencyMs, ...result } = await call(
    `tool("shell", { command: "npm start &" }, ""); finish("tool-calls");
     setTimeout(() => {
       text("It runs."); finish("stop", { input: 7 });
       const wait = () => emit({ type: "background_wait" });
       wait(); setInterval(wait, 200);
       ${helper("inherit", true)}
       process.on("SIGTERM", () => {});
       setInterval(() => {}, 1000);
     }, 900);`,
    { idle_ms: 600, timeout_ms: 20_000 },
  );

  assert.equal(result.error, undefined, "a pause between steps is no end");
  assert.equal(result.output, "It runs.");
  assert.equal(result.metadata?.left_running, true);
  assert.equal(result.metadata?.usage.fresh_input, 7);
  assert.ok(latencyMs !== undefined && latencyMs >= 900 && latencyMs < 1500, "without the wait");
  assert.equal(await helperIsGone(), true);
});

test("a run that goes on after an answer is not cut short", async () => {
  const result = await call(
    `text("First.", "m1"); finish();
     setTimeout(() => { text("Second.", "m2"); finish(); }, 200);`,
    { idle_ms: 600 },
  );

  assert.equal(result.output, "Second.");
  assert.equal(result.metadata?.left_running, undefined);

  const silent = await call('finish("stop"); setInterval(() => {}, 1000);', {
    idle_ms: 100,
    timeout_ms: 1000,
  });

  assert.deepEqual(silent, { error: "opencode timed out after 1000ms" }, "no answer, no result");
});

test("a run past its timeout is an error and leaves no process", async () => {
  const result = await call(
    `text("x"); finish(); ${helper("inherit", true)} process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`,
    { timeout_ms: 1000 },
  );

  assert.deepEqual(result, { error: "opencode timed out after 1000ms" });
  assert.equal(await helperIsGone(), true);
});

test("an aborted eval stops its run", async () => {
  const controller = new AbortController();
  const response = call(seenBy("setInterval(() => {}, 1000);"), {}, "task", controller.signal);
  await vi.waitFor(() => seen());
  const { TMPDIR } = seen().env;
  assert.ok(fs.existsSync(TMPDIR));
  controller.abort();
  assert.deepEqual(await response, { error: "opencode run aborted" });
  assert.equal(fs.existsSync(TMPDIR), false);
});

test("unknown event kinds and extra fields are ignored", async () => {
  const result = await call(`
    emit({ type: "future_event", extra: 1 });
    emit({ type: "text", part: { messageID: "m1", text: "ok", extra: true }, extra: 2 });
    finish("stop", { input: 1, extra: "ignored" });
  `);

  assert.equal(result.error, undefined);
  assert.equal(result.output, "ok");
});
