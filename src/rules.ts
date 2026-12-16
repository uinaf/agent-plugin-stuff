import fs from "node:fs";
import path from "node:path";
import type { LintReport } from "./lint.ts";

const ALLOWED_KEYS = new Set(["description", "globs", "trigger"]);
const ALLOWED_TRIGGERS = new Set(["always_on", "model_decision", "glob", "manual"]);
const UNSUPPORTED_MANIFEST = ".cursor-plugin/plugin.json";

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

interface ParsedRule {
  fields: Map<string, string>;
  body: string;
}

function parseFrontmatter(
  text: string,
  label: string,
  errors: Array<string>,
): ParsedRule | undefined {
  const lines = text.split("\n");
  const close = lines.indexOf("---", 1);

  if (close === -1) {
    errors.push(`${label}: frontmatter never closes`);

    return undefined;
  }

  const fields = new Map<string, string>();

  for (const line of lines.slice(1, close)) {
    const m = line.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);

    if (!m) {
      errors.push(`${label}: unparseable frontmatter line: ${line}`);
      continue;
    }

    const [, key, raw] = m;

    if (!ALLOWED_KEYS.has(key)) {
      errors.push(`${label}: unknown frontmatter key: ${key}`);
      continue;
    }

    if (fields.has(key)) {
      errors.push(`${label}: duplicate frontmatter key: ${key}`);
      continue;
    }

    fields.set(
      key,
      raw
        .replace(/^"(.*)"$/s, "$1")
        .replace(/^'(.*)'$/s, "$1")
        .trim(),
    );
  }

  return { fields, body: lines.slice(close + 1).join("\n") };
}

function checkFields(fields: ParsedRule["fields"], label: string, errors: Array<string>): void {
  const description = fields.get("description");
  const globs = fields.get("globs");
  const trigger = fields.get("trigger");

  if (description === "") {
    errors.push(`${label}: description must be non-empty`);
  }

  if (globs === "") {
    errors.push(`${label}: globs must be non-empty`);
  }

  if (trigger === undefined) {
    errors.push(`${label}: trigger is required when a rule has frontmatter`);
  } else if (!ALLOWED_TRIGGERS.has(trigger)) {
    errors.push(`${label}: invalid trigger: ${JSON.stringify(trigger)}`);
  }

  if (trigger === "model_decision" && !description) {
    errors.push(`${label}: description is required when trigger is model_decision`);
  }

  if (trigger === "glob" && !globs) {
    errors.push(`${label}: globs is required when trigger is glob`);
  }
}

export type RuleLintOptions = { readonly alwaysOn?: boolean };

export function lintRules(root: string, options: RuleLintOptions = {}): LintReport {
  const rulesDir = path.join(root, "rules");
  const errors: Array<string> = [];

  if (fs.existsSync(path.join(root, UNSUPPORTED_MANIFEST))) {
    errors.push(`${UNSUPPORTED_MANIFEST}: unsupported manifest; delete it`);
  }

  if (!fs.existsSync(rulesDir) || !fs.statSync(rulesDir).isDirectory()) {
    return { errors, count: 0 };
  }

  const names = fs
    .readdirSync(rulesDir, { withFileTypes: true })
    .filter((e) => e.isFile() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort();

  const mdNames = names.filter((name) => name.endsWith(".md"));

  for (const name of mdNames) {
    const label = `rules/${name}`;
    const text = normalizeText(fs.readFileSync(path.join(rulesDir, name), "utf8"));
    const hasFrontmatter = text === "---" || text.startsWith("---\n");
    const parsed = hasFrontmatter ? parseFrontmatter(text, label, errors) : undefined;
    const body = hasFrontmatter ? (parsed?.body ?? "") : text;

    if (parsed !== undefined) {
      checkFields(parsed.fields, label, errors);
    }

    if (body.trim() === "") {
      errors.push(`${label}: rule ${hasFrontmatter ? "body" : "file"} is empty`);
    } else {
      checkRelativeLinks(body, rulesDir, label, errors);
    }

    if (options.alwaysOn && parsed?.fields.get("trigger") !== "always_on") {
      errors.push(`${label}: trigger must be always_on`);
    }
  }

  for (const name of names.filter((n) => n.endsWith(".mdc"))) {
    const md = `rules/${name.slice(0, -1)}`;
    errors.push(
      `rules/${name}: .mdc rules are unsupported; keep the rule in ${md} and delete this file`,
    );
  }

  return { errors, count: mdNames.length };
}
