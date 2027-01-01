import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { get, isStringRecord, parseJson } from "./json.ts";
import type { ToolCall } from "./opencode-provider.ts";
import { changesSinceStart } from "./repository.ts";
import type { Changes } from "./repository.ts";
import { installedOnly, SKIPPED_DIRS } from "./sandbox.ts";

interface TransformContext {
  vars: { workdir: string; manifest: string; [key: string]: string };
  metadata?: { toolCalls?: Array<ToolCall> };
}

const PER_FILE_CAP = 16_000;
const TOTAL_CAP = 64_000;
const PER_COMMAND_CAP = 1000;
const COMMANDS_CAP = 12_000;

function safeSlice(text: string, end: number): string {
  let cut = text.slice(0, end);
  const last = cut.charCodeAt(cut.length - 1);

  if (last >= 0xd8_00 && last <= 0xdb_ff) {
    cut = cut.slice(0, -1);
  }

  return cut;
}

function cappedTotal(text: string): string {
  return text.length <= TOTAL_CAP
    ? text
    : `${safeSlice(text, TOTAL_CAP)}\n\n=== TRUNCATED: output files exceeded ${TOTAL_CAP} chars total ===`;
}

function capped(rel: string, text: string): string {
  if (text.length <= PER_FILE_CAP) {
    return `=== OUTPUT FILE: ${rel} ===\n${text}\n=== END OUTPUT FILE ===`;
  }

  return `=== OUTPUT FILE: ${rel} (truncated: showing ${PER_FILE_CAP} of ${text.length} chars) ===\n${safeSlice(text, PER_FILE_CAP)}\n=== END OUTPUT FILE ===`;
}

const SKILL_FILES = /\.opencode\b|\bSKILL\.md\b/;

function without(text: string, names: Array<string>, replacement: string): string {
  if (names.length === 0) {
    return text;
  }

  const any = names.map((name) => name.replaceAll(/[^\w-]/g, String.raw`\$&`)).join("|");

  return text.replaceAll(new RegExp(`(?<![\\w-])(?:${any})(?![\\w-])`, "g"), replacement);
}

// SAFETY: a skill's name or path would tell the judge which variant it grades.
function withoutSkills(command: string, skills: Array<string>, work: Array<string>): string {
  const namesSkill = (text: string): boolean => SKILL_FILES.test(without(text, work, ""));

  const visible = namesSkill(command)
    ? command
        .split(/\s*(?:&&|\|\||[;\n])\s*/)
        .filter((part) => !namesSkill(part))
        .join("; ")
    : command;

  return without(visible, skills, "[name]").trim();
}

function commandList(calls: Array<ToolCall>, skills: Array<string>, work: Array<string>): string {
  const lines = calls.flatMap(({ name, input, exit, is_error: failed }) => {
    const command = get(input, "command");

    if (name !== "shell" || typeof command !== "string") {
      return [];
    }

    const text = withoutSkills(command, skills, work);
    const cut = text.length > PER_COMMAND_CAP ? `${safeSlice(text, PER_COMMAND_CAP)} ...` : text;

    const outcome = exit ? `\n(exit ${exit})` : failed ? "\n(error)" : "";

    return cut === "" ? [] : [`$ ${cut}${outcome}`];
  });

  let omitted = 0;

  for (let size = lines.join("\n").length; size > COMMANDS_CAP; omitted++) {
    size -= lines[omitted].length + 1;
  }

  return [
    ...(omitted > 0 ? [`(${omitted} earlier commands omitted)`] : []),
    ...(lines.length > 0 ? lines.slice(omitted) : ["(none)"]),
  ].join("\n");
}

function repositoryReport(output: string, changes: Changes, calls: Array<ToolCall>): string {
  const changed = [...changes.diff.matchAll(/^diff --git a\/.* b\/(.*)$/gm)].map(
    ([, file]) => file,
  );

  const work = [...changed, ...changed.map((file) => path.dirname(file))]
    .filter((file) => SKILL_FILES.test(file) && !/^\.opencode(?:\/skills?)?$/.test(file))
    .sort((a, b) => b.length - a.length);

  const files = changes.diff.split(/^(?=diff --git )/m).map((file) => {
    const note = `\n=== TRUNCATED: showing ${PER_FILE_CAP} of ${file.length} chars ===\n`;

    return file.length > PER_FILE_CAP ? safeSlice(file, PER_FILE_CAP) + note : file;
  });

  return [
    output,
    `=== COMMANDS THE AGENT RAN (a failed one is followed by its exit code) ===\n${commandList(calls, changes.skills, work)}\n=== END COMMANDS ===`,
    `=== GIT DIFF OF THE AGENT'S WORK ===\n${cappedTotal(files.join("").trim()) || "(no file changed)"}\n=== END GIT DIFF ===`,
    ...(changes.unread === "" ? [] : [`=== NOT IN THE DIFF ===\n${changes.unread}`]),
  ].join("\n\n");
}

export default function transform(output: string, context: TransformContext): string {
  const workdir = context.vars.workdir;
  const changes = changesSinceStart(workdir);

  if (changes !== undefined) {
    return repositoryReport(output, changes, context.metadata?.toolCalls ?? []);
  }

  const manifest = parseJson(fs.readFileSync(context.vars.manifest, "utf8"));

  if (!isStringRecord(manifest)) {
    throw new Error(`${context.vars.manifest}: manifest must map paths to hashes`);
  }

  const sections: Array<{ rel: string; text: string }> = [];
  const visited = new Set<string>();
  const isInstalled = installedOnly(workdir);

  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);

      if (isInstalled(p)) {
        continue;
      }

      if (e.isDirectory()) {
        if (!SKIPPED_DIRS.has(e.name)) {
          walk(p);
        }
      } else if (e.isFile()) {
        const rel = path.relative(workdir, p);
        visited.add(rel);
        let body;

        try {
          body = fs.readFileSync(p);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          sections.push({ rel, text: `=== UNREADABLE FILE: ${rel} === (${detail})` });
          continue;
        }

        const hash = createHash("sha256").update(body).digest("hex");

        if (manifest[rel] !== hash) {
          sections.push({ rel, text: capped(rel, body.toString("utf8")) });
        }
      } else {
        const nrel = path.relative(workdir, p);
        sections.push({ rel: nrel, text: `=== NON-REGULAR FILE: ${nrel} ===` });
      }
    }
  };

  walk(workdir);

  for (const rel of Object.keys(manifest)) {
    if (!visited.has(rel)) {
      sections.push({
        rel,
        text: `=== DELETED FILE: ${rel} === (input file removed by the agent)`,
      });
    }
  }

  if (sections.length === 0) {
    return output;
  }

  sections.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  return `${output}\n\n${cappedTotal(sections.map((section) => section.text).join("\n\n"))}`;
}
