import fs from "node:fs";
import path from "node:path";

export const AGENT = "mock/agent-model#high";
export const JUDGE = "mock/judge-model";
export const KEY = "fixture-key-0123456789";

export function providerConfig(dir: string): string {
  const file = path.join(dir, "provider.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      providers: {
        mock: {
          package: "@ai-sdk/openai-compatible",
          settings: { baseURL: "http://127.0.0.1:9/v1", apiKey: "{env:SKILLCHECK_TEST_KEY}" },
          models: { "agent-model": {}, "judge-model": {} },
        },
        other: { settings: { apiKey: "{env:SKILLCHECK_TEST_UNSET}" }, models: { m: {} } },
      },
    }),
  );

  return file;
}

export function fakeOpencode(dir: string, body = "finish();", version = "2.99.99"): string {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(
    path.join(bin, "opencode"),
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("opencode v${version}");
  process.exit();
}
const model = args[args.indexOf("--model") + 1];
const prompt = fs.readFileSync(0, "utf8");
const config = JSON.parse(fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME, "opencode", "opencode.json"), "utf8"));
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
const text = (value, messageID = "m1") => emit({ type: "text", part: { messageID, text: value } });
const tool = (name, input, output, status = "completed", exit) => emit({ type: "tool_use", part: { tool: name, state: { status, input, output, metadata: { metadata: { exit } } } } });
const finish = (reason = "stop", tokens = {}, cost = 0) => emit({ type: "step_finish", part: { reason, tokens, cost } });
if (Object.values(config.providers)[0].settings.baseURL === "http://[") {
  emit({ type: "error", error: model.endsWith("#nope")
    ? { type: "provider.no-route", message: "Variant unavailable for " + model.replace("#", ": ") }
    : { type: "provider.invalid-request", message: "Invalid request URL" } });
  process.exit(1);
}
${body}
`,
    { mode: 0o755 },
  );

  return `${bin}${path.delimiter}${process.env.PATH}`;
}
