import fs from "node:fs";
import path from "node:path";
import type { LintReport } from "./lint.ts";

const ALLOWED_MDC_KEYS = new Set(["description", "alwaysApply", "globs", "trigger"]);
const ALLOWED_MD_KEYS = new Set(["description", "globs", "trigger"]);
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

function parseFrontmatter(
  text: string,
  label: string,
  allowedKeys: ReadonlySet<string>,
  errors: Array<string>,
): ParsedMdc | undefined {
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

    if (!allowedKeys.has(key)) {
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

  return { fields, body: lines.slice(close + 1).join("\n") };
}

function checkSharedFields(
  fields: ParsedMdc["fields"],
  label: string,
  errors: Array<string>,
): void {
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
}

function parseMd(text: string, label: string, errors: Array<string>): ParsedMdc | undefined {
  const parsed = parseFrontmatter(text, label, ALLOWED_MD_KEYS, errors);

  if (parsed === undefined) {
    return undefined;
  }

  const { fields } = parsed;
  checkSharedFields(fields, label, errors);

  const trigger = fields.get("trigger")?.value;

  if (trigger === undefined) {
    errors.push(`${label}: trigger is required when a .md rule has frontmatter`);
  }

  if (trigger === "model_decision" && !fields.get("description")?.value) {
    errors.push(`${label}: description is required when trigger is model_decision`);
  }

  if (trigger === "glob" && !fields.get("globs")?.value) {
    errors.push(`${label}: globs is required when trigger is glob`);
  }

  return parsed;
}

function parseMdc(text: string, label: string, errors: Array<string>): ParsedMdc | undefined {
  const parsed = parseFrontmatter(text, label, ALLOWED_MDC_KEYS, errors);

  if (parsed === undefined) {
    return undefined;
  }

  const { fields } = parsed;
  checkSharedFields(fields, label, errors);

  const alwaysApply = fields.get("alwaysApply");

  if (alwaysApply === undefined) {
    errors.push(`${label}: alwaysApply is required (true or false)`);
  } else if (alwaysApply.raw !== "true" && alwaysApply.raw !== "false") {
    errors.push(
      `${label}: alwaysApply must be true or false, got ${JSON.stringify(alwaysApply.raw)}`,
    );
  }

  const description = fields.get("description");
  const globs = fields.get("globs");

  if (alwaysApply?.raw === "true" && !description?.value) {
    errors.push(`${label}: description is required when alwaysApply is true`);
  }

  if (alwaysApply?.raw === "false" && !description?.value && !globs?.value) {
    errors.push(`${label}: description or globs is required when alwaysApply is false`);
  }

  return parsed;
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

      const rel = path.relative(root, full).replaceAll("\\", "/");

      if (declared.includes(rel)) {
        errors.push(`${manifestLabel}: rule listed twice: ${item}`);
        continue;
      }

      declared.push(rel);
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

export type RuleLintOptions = { readonly alwaysOn?: boolean };

export function lintRules(root: string, options: RuleLintOptions = {}): LintReport {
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
  const mdDescriptions = new Map<string, string | undefined>();

  for (const name of mdNames) {
    const file = path.join(rulesDir, `${name}.md`);
    const label = path.relative(root, file).replaceAll("\\", "/");
    const text = normalizeText(fs.readFileSync(file, "utf8"));
    const hasFrontmatter = text === "---" || text.startsWith("---\n");
    const parsed = hasFrontmatter ? parseMd(text, label, errors) : undefined;
    const body = hasFrontmatter ? (parsed?.body ?? "") : text;
    const trimmed = body.trim();

    if (trimmed === "") {
      errors.push(`${label}: rule ${hasFrontmatter ? "body" : "file"} is empty`);
    } else {
      checkRelativeLinks(body, rulesDir, label, errors);
    }

    if (!hasFrontmatter || parsed !== undefined) {
      mdBodies.set(name, trimmed);
      mdDescriptions.set(name, parsed?.fields.get("description")?.value);
    }

    if (options.alwaysOn && parsed?.fields.get("trigger")?.value !== "always_on") {
      errors.push(`${label}: trigger must be always_on`);
    }

    if (hasCursorManifest && !mdcSet.has(name)) {
      errors.push(`${label}: missing Cursor copy rules/${name}.mdc`);
    }
  }

  for (const name of mdcNames) {
    const file = path.join(rulesDir, `${name}.mdc`);
    const label = path.relative(root, file).replaceAll("\\", "/");
    const text = normalizeText(fs.readFileSync(file, "utf8"));
    const parsed = parseMdc(text, label, errors);

    if (options.alwaysOn && !mdSet.has(name)) {
      errors.push(`${label}: missing rules/${name}.md copy`);
    }

    if (parsed === undefined) {
      continue;
    }

    if (options.alwaysOn && parsed.fields.get("alwaysApply")?.raw !== "true") {
      errors.push(`${label}: alwaysApply must be true`);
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

    const mdDescription = mdDescriptions.get(name);

    if (mdDescription !== undefined && mdDescription !== parsed.fields.get("description")?.value) {
      errors.push(`${label}: description differs from rules/${name}.md`);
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
