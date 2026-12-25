import fs from "node:fs";
import path from "node:path";
import type { ToolCall } from "./opencode-provider.ts";

interface EvidenceContext {
  vars: { workdir?: unknown };
  config?: { skill?: unknown; required?: unknown; forbidden?: unknown };
  metadata?: Metadata | null;
  providerResponse?: { metadata?: Metadata | null } | null;
}

interface Metadata {
  toolCalls?: unknown;
}

function real(file: string): string | undefined {
  try {
    return fs.realpathSync(file);
  } catch {
    return undefined;
  }
}

const completedCalls = (value: unknown): Array<ToolCall> =>
  Array.isArray(value)
    ? value.filter(
        (c): c is ToolCall => c !== null && typeof c === "object" && c.is_error === false,
      )
    : [];

const inputOf = (call: ToolCall, key: string): unknown =>
  (call.input as Record<string, unknown> | null | undefined)?.[key];

export function skillEvidence(context: EvidenceContext): string | undefined {
  const skill = context.config?.skill;
  const workdir = context.vars.workdir;

  if (typeof skill !== "string" || typeof workdir !== "string") {
    return undefined;
  }

  const calls = completedCalls((context.metadata ?? context.providerResponse?.metadata)?.toolCalls);

  if (calls.some((c) => c.name === "skill" && inputOf(c, "id") === skill)) {
    return `skill call ${skill}`;
  }

  const installed = real(path.join(workdir, ".opencode", "skills", skill, "SKILL.md"));

  if (installed === undefined) {
    return undefined;
  }

  const root = real(workdir) ?? workdir;

  const read = calls.some((c) => {
    const file = inputOf(c, "path");

    if (c.name !== "read" || typeof file !== "string") {
      return false;
    }

    const named = path.resolve(workdir, file);

    const inside = [workdir, root].some((w) => {
      const rel = path.relative(w, named);

      return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    });

    return inside && real(named) === installed;
  });

  if (read) {
    return `read of the installed ${skill}/SKILL.md`;
  }

  const opening = fs.readFileSync(installed, "utf8").slice(0, 300).trim();

  if (
    opening.length >= 40 &&
    calls.some((c) => c.name === "shell" && c.output?.includes(opening) === true)
  ) {
    return `shell read of the installed ${skill}/SKILL.md`;
  }

  return undefined;
}

export function loadedSkills(workdir: string, toolCalls: Array<ToolCall>): Array<string> {
  const installedAt = path.join(workdir, ".opencode", "skills");
  const installed = fs.existsSync(installedAt) ? fs.readdirSync(installedAt) : [];
  const called = toolCalls.map((c) => (c.name === "skill" ? inputOf(c, "id") : undefined));

  return [...new Set([...called, ...installed])]
    .filter((skill) => typeof skill === "string")
    .filter((skill) =>
      skillEvidence({ vars: { workdir }, config: { skill }, metadata: { toolCalls } }),
    )
    .sort();
}

export default function assertSkillUsed(
  _output: string,
  context: EvidenceContext,
): { pass: boolean; score: number; reason: string } {
  const evidence = skillEvidence(context);
  const forbidden = context.config?.forbidden === true;
  const required = !forbidden && context.config?.required !== false;
  const used = evidence !== undefined;
  const skill = String(context.config?.skill);

  return {
    pass: forbidden ? !used : used || !required,
    score: used ? 1 : 0,
    reason: used
      ? `skill used: ${evidence}${forbidden ? " (forbidden for this scenario)" : ""}`
      : `skill ${skill} not loaded${required || forbidden ? "" : " (optional for this scenario)"}`,
  };
}
