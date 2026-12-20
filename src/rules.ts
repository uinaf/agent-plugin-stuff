import fs from "node:fs";
import path from "node:path";
import type { LintReport } from "./lint.ts";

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

export function lintRules(root: string): LintReport {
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

    if (text.trim() === "") {
      errors.push(`${label}: rule file is empty`);
    } else {
      checkRelativeLinks(text, rulesDir, label, errors);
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
