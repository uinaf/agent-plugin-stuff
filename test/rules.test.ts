import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vite-plus/test";
import { lintRules } from "../src/rules.ts";

const bin = path.join(import.meta.dirname, "..", "src", "rulecheck.ts");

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

test("lintRules: paired .md and .mdc registered in .cursor-plugin/plugin.json pass", () => {
  withTempDir((dir) => {
    const body = "## Style\n\n- Keep it short.\n";
    writeFile(dir, "rules/style.md", body);
    writeFile(
      dir,
      "rules/style.mdc",
      `---\ndescription: Style rules\nalwaysApply: true\n---\n\n${body}`,
    );
    writeFile(
      dir,
      ".cursor-plugin/plugin.json",
      JSON.stringify({ name: "demo", description: "demo", rules: ["rules/style.mdc"] }),
    );

    assert.deepEqual(lintRules(dir), { errors: [], count: 1 });
  });
});

test("lintRules: catches missing .mdc copy when .cursor-plugin/plugin.json exists", () => {
  withTempDir((dir) => {
    writeFile(dir, "rules/comms.md", "## Comms\n\n- Short lines.\n");
    writeFile(
      dir,
      ".cursor-plugin/plugin.json",
      JSON.stringify({ name: "demo", description: "demo" }),
    );

    const report = lintRules(dir);
    assert.equal(report.count, 1);
    assert.ok(report.errors.some((e) => e.includes("missing Cursor copy rules/comms.mdc")));
  });
});

test("lintRules: catches drifted .mdc body", () => {
  withTempDir((dir) => {
    writeFile(dir, "rules/comms.md", "## Comms\n\n- Short lines.\n");
    writeFile(
      dir,
      "rules/comms.mdc",
      "---\ndescription: Comms\nalwaysApply: true\n---\n\n## Comms\n\n- Different.\n",
    );
    writeFile(
      dir,
      ".cursor-plugin/plugin.json",
      JSON.stringify({ name: "demo", description: "demo", rules: ["rules/comms.mdc"] }),
    );

    const report = lintRules(dir);
    assert.ok(report.errors.some((e) => e.includes("body differs from rules/comms.md")));
  });
});

test("lintRules: rejects bare .md registered in .cursor-plugin/plugin.json", () => {
  withTempDir((dir) => {
    const body = "## Comms\n\n- Short lines.\n";
    writeFile(dir, "rules/comms.md", body);
    writeFile(dir, "rules/comms.mdc", `---\ndescription: Comms\nalwaysApply: true\n---\n\n${body}`);
    writeFile(
      dir,
      ".cursor-plugin/plugin.json",
      JSON.stringify({ name: "demo", description: "demo", rules: ["rules/comms.md"] }),
    );

    const report = lintRules(dir);
    assert.ok(report.errors.some((e) => e.includes("must end with .mdc: rules/comms.md")));
    assert.ok(report.errors.some((e) => e.includes("missing rules/comms.mdc in rules")));
  });
});

test("lintRules: catches missing rules field in .cursor-plugin/plugin.json when .mdc exists", () => {
  withTempDir((dir) => {
    const body = "## Comms\n\n- Short lines.\n";
    writeFile(dir, "rules/comms.md", body);
    writeFile(dir, "rules/comms.mdc", `---\ndescription: Comms\nalwaysApply: true\n---\n\n${body}`);
    writeFile(
      dir,
      ".cursor-plugin/plugin.json",
      JSON.stringify({ name: "demo", description: "demo" }),
    );

    const report = lintRules(dir);
    assert.ok(report.errors.some((e) => e.includes("missing rules field for rules/*.mdc")));
  });
});

test("lintRules: accepts Antigravity frontmatter on .md that matches the .mdc copy", () => {
  withTempDir((dir) => {
    const body = "## Style\n\n- Keep it short.\n";
    writeFile(
      dir,
      "rules/style.md",
      `---\ntrigger: always_on\ndescription: Style rules\n---\n\n${body}`,
    );
    writeFile(
      dir,
      "rules/style.mdc",
      `---\ndescription: Style rules\nalwaysApply: true\n---\n\n${body}`,
    );
    writeFile(
      dir,
      ".cursor-plugin/plugin.json",
      JSON.stringify({ name: "demo", description: "demo", rules: ["rules/style.mdc"] }),
    );

    assert.deepEqual(lintRules(dir), { errors: [], count: 1 });

    writeFile(dir, "rules/style.md", `---\ntrigger: always_on\ndescription: Other\n---\n\n${body}`);

    assert.deepEqual(lintRules(dir).errors, [
      "rules/style.mdc: description differs from rules/style.md",
    ]);
  });
});

test("lintRules: rejects bad frontmatter in .md and .mdc", () => {
  withTempDir((dir) => {
    writeFile(dir, "rules/bad.md", "---\nalwaysApply: true\n---\n\n# Bad\n");
    writeFile(dir, "rules/bad.mdc", "---\nunknown: 1\nalwaysApply: yes\n---\n\n# Bad\n");

    const report = lintRules(dir);
    assert.ok(
      report.errors.some((e) => e.includes("bad.md: unknown frontmatter key: alwaysApply")),
    );
    assert.ok(report.errors.some((e) => e.includes("bad.md: trigger is required")));
    assert.ok(report.errors.some((e) => e.includes("unknown frontmatter key: unknown")));
    assert.ok(report.errors.some((e) => e.includes("alwaysApply must be true or false")));
  });
});

test("lintRules: supports conditional .mdc with alwaysApply false and globs", () => {
  withTempDir((dir) => {
    writeFile(dir, "rules/ts.mdc", "---\nglobs: **/*.ts\nalwaysApply: false\n---\n\nUse strict.\n");
    writeFile(
      dir,
      ".cursor-plugin/plugin.json",
      JSON.stringify({ name: "demo", description: "demo", rules: ["rules/ts.mdc"] }),
    );

    assert.deepEqual(lintRules(dir), { errors: [], count: 1 });
  });
});

test("lintRules: catches broken relative links in rules", () => {
  withTempDir((dir) => {
    writeFile(dir, "rules/ref.md", "See [missing](./nope.md) and [ok](https://example.com).\n");

    const report = lintRules(dir);
    assert.ok(report.errors.some((e) => e.includes("link target does not exist: ./nope.md")));
  });
});

test("rulecheck CLI exits 0 on clean root and 1 on broken root", () => {
  withTempDir((dir) => {
    const body = "## Style\n\n- Crisp.\n";
    writeFile(dir, "rules/style.md", body);
    writeFile(dir, "rules/style.mdc", `---\ndescription: Style\nalwaysApply: true\n---\n\n${body}`);
    writeFile(
      dir,
      ".cursor-plugin/plugin.json",
      JSON.stringify({ name: "demo", description: "demo", rules: ["rules/style.mdc"] }),
    );

    const ok = spawnSync(process.execPath, [bin, dir], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /rule lint: 1 rule\(s\) clean/);

    writeFile(
      dir,
      "rules/style.mdc",
      `---\ndescription: Style\nalwaysApply: true\n---\n\nchanged\n`,
    );
    const bad = spawnSync(process.execPath, [bin, "lint", "--root", dir], { encoding: "utf8" });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /body differs from rules\/style\.md/);
  });
});

test("lintRules: --always-on requires always_on and alwaysApply true on both copies", () => {
  withTempDir((dir) => {
    const body = "## Style\n\n- Keep it short.\n";
    const md = (trigger: string) => `---\ntrigger: ${trigger}\ndescription: Style\n---\n\n${body}`;

    const mdc = (alwaysApply: string) =>
      `---\ndescription: Style\nalwaysApply: ${alwaysApply}\n---\n\n${body}`;

    writeFile(dir, "rules/style.md", md("always_on"));
    writeFile(dir, "rules/style.mdc", mdc("true"));

    assert.deepEqual(lintRules(dir, { alwaysOn: true }), { errors: [], count: 1 });

    writeFile(dir, "rules/style.md", md("manual"));
    writeFile(dir, "rules/style.mdc", mdc("false"));

    assert.deepEqual(lintRules(dir).errors, []);
    assert.deepEqual(lintRules(dir, { alwaysOn: true }).errors, [
      "rules/style.md: trigger must be always_on",
      "rules/style.mdc: alwaysApply must be true",
    ]);

    writeFile(dir, "rules/style.md", body);

    assert.deepEqual(lintRules(dir, { alwaysOn: true }).errors, [
      "rules/style.md: trigger must be always_on",
      "rules/style.mdc: alwaysApply must be true",
    ]);
  });
});

test("lintRules: --always-on rejects a .mdc without a .md copy", () => {
  withTempDir((dir) => {
    writeFile(dir, "rules/solo.mdc", "---\ndescription: Solo\nalwaysApply: true\n---\n\nSolo.\n");

    assert.deepEqual(lintRules(dir).errors, []);
    assert.deepEqual(lintRules(dir, { alwaysOn: true }).errors, [
      "rules/solo.mdc: missing rules/solo.md copy",
    ]);
  });
});

test("lintRules: rejects a rule listed twice in .cursor-plugin/plugin.json", () => {
  withTempDir((dir) => {
    writeFile(dir, "rules/ts.mdc", "---\nglobs: **/*.ts\nalwaysApply: false\n---\n\nUse strict.\n");
    writeFile(
      dir,
      ".cursor-plugin/plugin.json",
      JSON.stringify({
        name: "demo",
        description: "demo",
        rules: ["rules/ts.mdc", "./rules/ts.mdc"],
      }),
    );

    assert.deepEqual(lintRules(dir).errors, [
      ".cursor-plugin/plugin.json: rule listed twice: ./rules/ts.mdc",
    ]);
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
