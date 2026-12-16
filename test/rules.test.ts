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

function rule(frontmatter: Array<string>): string {
  return `---\n${frontmatter.join("\n")}\n---\n\n${body}`;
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

test("lintRules: accepts every Antigravity trigger with its required field", () => {
  withTempDir((dir) => {
    writeFile(dir, "rules/always.md", rule(["trigger: always_on", "description: Style rules"]));
    writeFile(dir, "rules/decision.md", rule(["trigger: model_decision", 'description: "Style"']));
    writeFile(dir, "rules/glob.md", rule(["trigger: glob", "globs: **/*.ts"]));
    writeFile(dir, "rules/manual.md", rule(["trigger: manual"]));

    assert.deepEqual(lintRules(dir), { errors: [], count: 4 });
  });
});

test("lintRules: rejects bad frontmatter", () => {
  withTempDir((dir) => {
    writeFile(dir, "rules/decision.md", rule(["trigger: model_decision"]));
    writeFile(dir, "rules/dupe.md", rule(["trigger: manual", "trigger: manual"]));
    writeFile(dir, "rules/empty.md", rule(["trigger: manual", 'description: ""', "globs:"]));
    writeFile(dir, "rules/glob.md", rule(["trigger: glob"]));
    writeFile(dir, "rules/key.md", rule(["alwaysApply: true"]));
    writeFile(dir, "rules/open.md", "---\ntrigger: manual\n\n# Open\n");
    writeFile(dir, "rules/trigger.md", rule(["trigger: sometimes"]));

    assert.deepEqual(lintRules(dir), {
      errors: [
        "rules/decision.md: description is required when trigger is model_decision",
        "rules/dupe.md: duplicate frontmatter key: trigger",
        "rules/empty.md: description must be non-empty",
        "rules/empty.md: globs must be non-empty",
        "rules/glob.md: globs is required when trigger is glob",
        "rules/key.md: unknown frontmatter key: alwaysApply",
        "rules/key.md: trigger is required when a rule has frontmatter",
        "rules/open.md: frontmatter never closes",
        "rules/open.md: rule body is empty",
        'rules/trigger.md: invalid trigger: "sometimes"',
      ],
      count: 7,
    });
  });
});

test("lintRules: catches broken relative links in rules", () => {
  withTempDir((dir) => {
    writeFile(dir, "rules/ref.md", "See [missing](./nope.md) and [ok](https://example.com).\n");
    writeFile(dir, "rules/sibling.md", `---\ntrigger: manual\n---\n\nSee [ref](ref.md).\n`);

    assert.deepEqual(lintRules(dir).errors, [
      "rules/ref.md: link target does not exist: ./nope.md",
    ]);
  });
});

test("lintRules: --always-on requires trigger: always_on on every rule", () => {
  withTempDir((dir) => {
    writeFile(dir, "rules/style.md", rule(["trigger: always_on"]));

    assert.deepEqual(lintRules(dir, { alwaysOn: true }), { errors: [], count: 1 });

    for (const trigger of ["manual", "model_decision", "glob"]) {
      writeFile(
        dir,
        "rules/style.md",
        rule([`trigger: ${trigger}`, "description: Style", "globs: **/*.ts"]),
      );

      assert.deepEqual(lintRules(dir).errors, []);
      assert.deepEqual(lintRules(dir, { alwaysOn: true }).errors, [
        "rules/style.md: trigger must be always_on",
      ]);
    }
  });
});

test("lintRules: --always-on rejects a rule without frontmatter", () => {
  withTempDir((dir) => {
    writeFile(dir, "rules/plain.md", body);

    assert.deepEqual(lintRules(dir).errors, []);
    assert.deepEqual(lintRules(dir, { alwaysOn: true }).errors, [
      "rules/plain.md: trigger must be always_on",
    ]);
  });
});

test("lintRules: rejects a .mdc rule, with or without a .md rule of the same name", () => {
  withTempDir((dir) => {
    const mdc = `---\ndescription: Style\nalwaysApply: true\n---\n\n${body}`;
    writeFile(dir, "rules/solo.mdc", mdc);
    writeFile(dir, "rules/style.md", rule(["trigger: always_on"]));
    writeFile(dir, "rules/style.mdc", mdc);

    const expected = {
      errors: [
        "rules/solo.mdc: .mdc rules are unsupported; keep the rule in rules/solo.md and delete this file",
        "rules/style.mdc: .mdc rules are unsupported; keep the rule in rules/style.md and delete this file",
      ],
      count: 1,
    };

    assert.deepEqual(lintRules(dir), expected);
    assert.deepEqual(lintRules(dir, { alwaysOn: true }), expected);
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

    writeFile(dir, "rules/style.md", rule(["trigger: always_on"]));

    assert.deepEqual(lintRules(dir), { errors, count: 1 });
  });
});

test("rulecheck CLI exits 0 on clean root and 1 on broken root", () => {
  withTempDir((dir) => {
    writeFile(dir, "rules/style.md", rule(["trigger: always_on"]));

    const ok = spawnSync(process.execPath, [bin, dir], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /rule lint: 1 rule\(s\) clean/);

    writeFile(dir, "rules/style.md", rule(["trigger: sometimes"]));
    const bad = spawnSync(process.execPath, [bin, "lint", "--root", dir], { encoding: "utf8" });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /rules\/style\.md: invalid trigger: "sometimes"/);
    assert.match(bad.stderr, /rule lint: 1 error\(s\) across 1 rule\(s\)/);
  });
});

test("rulecheck CLI applies --always-on", () => {
  withTempDir((dir) => {
    writeFile(dir, "rules/plain.md", "## Plain\n\n- Rule.\n");

    const loose = spawnSync(process.execPath, [bin, dir], { encoding: "utf8" });
    assert.equal(loose.status, 0, loose.stderr);

    const strict = spawnSync(process.execPath, [bin, dir, "--always-on"], { encoding: "utf8" });
    assert.equal(strict.status, 1);
    assert.match(strict.stderr, /rules\/plain\.md: trigger must be always_on/);
  });
});
