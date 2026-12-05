import fs from "node:fs";
import path from "node:path";
import type { LintReport } from "./lint.ts";

const ALLOWED_MDC_KEYS = new Set(["description", "alwaysApply", "globs", "trigger"]);
const ALLOWED_TRIGGERS = new Set(["always_on", "model_decision", "glob", "manual"]);

function normalizeText(raw: string): string {
  return raw.replaceAll(/\r\n?/g, "\n");
}

function checkRelativeLinks(body: string, dir: string, label: string, errors: Array<string>): void {
  const cleaned = body.replaceAll(/^```[\s\S]*?^```/gm, "").replaceAll(/`[^`\n]*`/g, "");

  for (const link of cleaned.matchAll(/\]\(\s*(<[^>\n]*>|[^)\s]+)(?:\s+"[^"\n]*")?\s*\)/g)) {
    const target = link[1].replace(/^<(.*)>$/, "$1");

    if (/^[a-z][a-z+.-]*:/.test(target) || target.startsWith("#") || target === "") {
      continue;
    }

    const resolved = path.join(dir, target.split("#")[0]);

    if (!fs.existsSync(resolved)) {
      errors.push(`${label}: link target does not exist: ${target}`);
    }
  }
}

interface ParsedMdc {
  fields: Map<string, { raw: string; value: string }>;
  body: string;
}

function parseMdc(text: string, label: string, errors: Array<string>): ParsedMdc | undefined {
  const lines = text.split("\n");

  if (lines[0] !== "---") {
    errors.push(`${label}: frontmatter must open with --- on line 1`);

    return undefined;
  }

  const close = lines.indexOf("---", 1);

  if (close === -1) {
    errors.push(`${label}: frontmatter never closes`);

    return undefined;
  }

  const fields = new Map<string, { raw: string; value: string }>();

  for (const line of lines.slice(1, close)) {
    const m = line.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);

    if (!m) {
      errors.push(`${label}: unparseable frontmatter line: ${line}`);
      continue;
    }

    const [, key, raw] = m;

    if (!ALLOWED_MDC_KEYS.has(key)) {
      errors.push(`${label}: unknown frontmatter key: ${key}`);
      continue;
    }

    if (fields.has(key)) {
      errors.push(`${label}: duplicate frontmatter key: ${key}`);
      continue;
    }

    const value = raw
      .replace(/^"(.*)"$/s, "$1")
      .replace(/^'(.*)'$/s, "$1")
      .trim();

    fields.set(key, { raw: raw.trim(), value });
  }

  const alwaysApply = fields.get("alwaysApply");

  if (alwaysApply === undefined) {
    errors.push(`${label}: alwaysApply is required (true or false)`);
  } else if (alwaysApply.raw !== "true" && alwaysApply.raw !== "false") {
    errors.push(
      `${label}: alwaysApply must be true or false, got ${JSON.stringify(alwaysApply.raw)}`,
    );
  }

  const description = fields.get("description");

  if (description !== undefined && description.value === "") {
    errors.push(`${label}: description must be non-empty`);
  }

  const globs = fields.get("globs");

  if (globs !== undefined && globs.value === "") {
    errors.push(`${label}: globs must be non-empty`);
  }

  const trigger = fields.get("trigger");

  if (trigger !== undefined && !ALLOWED_TRIGGERS.has(trigger.value)) {
    errors.push(`${label}: invalid trigger: ${JSON.stringify(trigger.value)}`);
  }

  if (alwaysApply?.raw === "true" && !description?.value) {
    errors.push(`${label}: description is required when alwaysApply is true`);
  }

  if (alwaysApply?.raw === "false" && !description?.value && !globs?.value) {
    errors.push(`${label}: description or globs is required when alwaysApply is false`);
  }

  return { fields, body: lines.slice(close + 1).join("\n") };
}

function resolveDeclaredRulePaths(
  rawRules: unknown,
  root: string,
  manifestLabel: string,
  errors: Array<string>,
): Array<string> {
  if (typeof rawRules === "string") {
    const full = path.resolve(root, rawRules);

    if (!fs.existsSync(full)) {
      errors.push(`${manifestLabel}: rules path does not exist: ${rawRules}`);

      return [];
    }

    const stat = fs.statSync(full);

    if (stat.isDirectory()) {
      return fs
        .readdirSync(full, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".mdc"))
        .map((entry) => path.relative(root, path.join(full, entry.name)).replaceAll("\\", "/"))
        .sort();
    }

    if (!rawRules.endsWith(".mdc")) {
      errors.push(`${manifestLabel}: rule path must end with .mdc: ${rawRules}`);
    }

    return [path.relative(root, full).replaceAll("\\", "/")];
  }

  if (Array.isArray(rawRules)) {
    const declared: Array<string> = [];

    for (const item of rawRules) {
      if (typeof item !== "string" || item.trim() === "") {
        errors.push(`${manifestLabel}: rules entries must be non-empty strings`);
        continue;
      }

      const full = path.resolve(root, item);

      if (!fs.existsSync(full)) {
        errors.push(`${manifestLabel}: listed rule does not exist: ${item}`);
        continue;
      }

      if (!item.endsWith(".mdc")) {
        errors.push(`${manifestLabel}: rule path must end with .mdc: ${item}`);
      }

      declared.push(path.relative(root, full).replaceAll("\\", "/"));
    }

    return declared;
  }

  errors.push(`${manifestLabel}: rules must be a string path or an array of .mdc paths`);

  return [];
}

function readCursorManifest(
  manifestPath: string,
  manifestLabel: string,
  errors: Array<string>,
): Record<string, unknown> | undefined {
  let parsed: unknown;

  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    errors.push(`${manifestLabel}: invalid JSON: ${message}`);

    return undefined;
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    errors.push(`${manifestLabel}: manifest must be a JSON object`);

    return undefined;
  }

  return parsed as Record<string, unknown>;
}

export function lintRules(root: string): LintReport {
  const rulesDir = path.join(root, "rules");
  const cursorManifestPath = path.join(root, ".cursor-plugin/plugin.json");
  const hasRulesDir = fs.existsSync(rulesDir) && fs.statSync(rulesDir).isDirectory();
  const hasCursorManifest = fs.existsSync(cursorManifestPath);

  if (!hasRulesDir && !hasCursorManifest) {
    return { errors: [], count: 0 };
  }

  const errors: Array<string> = [];

  const entries = hasRulesDir
    ? fs
        .readdirSync(rulesDir, { withFileTypes: true })
        .filter((e) => e.isFile() && !e.name.startsWith("."))
    : [];

  const mdNames = entries
    .filter((e) => e.name.endsWith(".md"))
    .map((e) => e.name.slice(0, -3))
    .sort();

  const mdcNames = entries
    .filter((e) => e.name.endsWith(".mdc"))
    .map((e) => e.name.slice(0, -4))
    .sort();

  const mdSet = new Set(mdNames);
  const mdcSet = new Set(mdcNames);
  const mdBodies = new Map<string, string>();

  for (const name of mdNames) {
    const file = path.join(rulesDir, `${name}.md`);
    const label = path.relative(root, file).replaceAll("\\", "/");
    const text = normalizeText(fs.readFileSync(file, "utf8"));
    const trimmed = text.trim();

    if (trimmed === "") {
      errors.push(`${label}: rule file is empty`);
    } else if (trimmed === "---" || trimmed.startsWith("---\n")) {
      errors.push(`${label}: bare .md rule must not contain YAML frontmatter`);
    } else {
      checkRelativeLinks(text, rulesDir, label, errors);
    }

    mdBodies.set(name, trimmed);

    if (hasCursorManifest && !mdcSet.has(name)) {
      errors.push(`${label}: missing Cursor copy rules/${name}.mdc`);
    }
  }

  for (const name of mdcNames) {
    const file = path.join(rulesDir, `${name}.mdc`);
    const label = path.relative(root, file).replaceAll("\\", "/");
    const text = normalizeText(fs.readFileSync(file, "utf8"));
    const parsed = parseMdc(text, label, errors);

    if (parsed === undefined) {
      continue;
    }

    const bodyTrimmed = parsed.body.trim();

    if (bodyTrimmed === "") {
      errors.push(`${label}: rule body is empty`);
    } else if (!mdSet.has(name)) {
      checkRelativeLinks(parsed.body, rulesDir, label, errors);
    }

    const mdBody = mdBodies.get(name);

    if (mdBody !== undefined && bodyTrimmed !== mdBody) {
      errors.push(`${label}: body differs from rules/${name}.md`);
    }
  }

  if (hasCursorManifest) {
    const manifestLabel = ".cursor-plugin/plugin.json";
    const manifest = readCursorManifest(cursorManifestPath, manifestLabel, errors);

    if (manifest !== undefined && (mdcNames.length > 0 || manifest.rules !== undefined)) {
      if (manifest.rules === undefined) {
        errors.push(`${manifestLabel}: missing rules field for rules/*.mdc`);
      } else {
        const declared = resolveDeclaredRulePaths(manifest.rules, root, manifestLabel, errors);
        const expected = mdcNames.map((name) => `rules/${name}.mdc`);

        for (const rel of expected) {
          if (!declared.includes(rel)) {
            errors.push(`${manifestLabel}: missing ${rel} in rules`);
          }
        }

        for (const rel of declared) {
          if (rel.endsWith(".mdc") && !expected.includes(rel)) {
            errors.push(`${manifestLabel}: listed rule ${rel} is outside rules/*.mdc`);
          }
        }
      }
    }
  }

  const uniqueRules = new Set([...mdNames, ...mdcNames]);

  return { errors, count: uniqueRules.size };
}
