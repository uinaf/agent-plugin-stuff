import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vite-plus/test";
import { lintRules } from "../src/rules.ts";

const bin = path.join(import.meta.dirname, "..", "src", "rulecheck.ts");
const body = "## Style\n\n- Keep it short.\n";

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rulecheck-test-"));

  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeFile(root: string, rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

test("lintRules: empty root is clean with 0 rules", () => {
  withTempDir((dir) => {
    assert.deepEqual(lintRules(dir), { errors: [], count: 0 });
  });
});

test("lintRules: a rule without frontmatter passes", () => {
  withTempDir((dir) => {
    writeFile(dir, "rules/style.md", body);

    assert.deepEqual(lintRules(dir), { errors: [], count: 1 });
  });
});

test("lintRules: catches broken relative links in rules", () => {
  withTempDir((dir) => {
    writeFile(dir, "rules/ref.md", "See [missing](./nope.md) and [ok](https://example.com).\n");
    writeFile(dir, "rules/sibling.md", "See [ref](ref.md).\n");

    assert.deepEqual(lintRules(dir).errors, [
      "rules/ref.md: link target does not exist: ./nope.md",
    ]);
  });
});

test("lintRules: rejects a .mdc rule, with or without a .md rule of the same name", () => {
  withTempDir((dir) => {
    const mdc = `---\ndescription: Style\nalwaysApply: true\n---\n\n${body}`;
    writeFile(dir, "rules/solo.mdc", mdc);
    writeFile(dir, "rules/style.md", body);
    writeFile(dir, "rules/style.mdc", mdc);

    const expected = {
      errors: [
        "rules/solo.mdc: .mdc rules are unsupported; keep the rule in rules/solo.md and delete this file",
        "rules/style.mdc: .mdc rules are unsupported; keep the rule in rules/style.md and delete this file",
      ],
      count: 1,
    };

    assert.deepEqual(lintRules(dir), expected);
  });
});

test("lintRules: rejects a .cursor-plugin manifest, with or without rules", () => {
  withTempDir((dir) => {
    writeFile(
      dir,
      ".cursor-plugin/plugin.json",
      JSON.stringify({ name: "demo", description: "demo", rules: ["rules/style.md"] }),
    );

    const errors = [".cursor-plugin/plugin.json: unsupported manifest; delete it"];
    assert.deepEqual(lintRules(dir), { errors, count: 0 });

    writeFile(dir, "rules/style.md", body);

    assert.deepEqual(lintRules(dir), { errors, count: 1 });
  });
});

test("rulecheck CLI exits 0 on clean root and 1 on broken root", () => {
  withTempDir((dir) => {
    writeFile(dir, "rules/style.md", body);

    const ok = spawnSync(process.execPath, [bin, dir], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /rule lint: 1 rule\(s\) clean/);

    writeFile(dir, "rules/style.md", "  \n");
    const bad = spawnSync(process.execPath, [bin, "lint", "--root", dir], { encoding: "utf8" });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /rules\/style\.md: rule file is empty/);
    assert.match(bad.stderr, /rule lint: 1 error\(s\) across 1 rule\(s\)/);
  });
});
