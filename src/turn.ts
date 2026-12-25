import fs from "node:fs";
import path from "node:path";
import type { ToolCall } from "./opencode-provider.ts";

const REPLY = "reply.txt";
const CALLS = "calls.jsonl";

// SAFETY: owner-only and outside the workdir, so no agent can read what another trial did or rewrite its own record.
export function saveTurn(trialDir: string, reply: string, calls: Array<ToolCall>): void {
  const lines = calls.map(({ name, input, exit, is_error: failed }) =>
    JSON.stringify({ tool: name, input, status: failed ? "error" : "completed", exit }),
  );

  for (const [file, text] of [
    [REPLY, reply],
    [CALLS, lines.map((line) => `${line}\n`).join("")],
  ]) {
    fs.writeFileSync(path.join(trialDir, file), text, { mode: 0o600 });
  }
}

export function copyTurn(trialDir: string, dir: string): { REPLY: string; CALLS: string } {
  const [reply, calls] = [REPLY, CALLS].map((file) => {
    const copy = path.join(dir, file);
    fs.copyFileSync(path.join(trialDir, file), copy);

    return copy;
  });

  return { REPLY: reply, CALLS: calls };
}
