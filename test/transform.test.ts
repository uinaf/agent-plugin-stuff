import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vite-plus/test";
import { installedOnly, recordInstalled } from "../src/sandbox.ts";
import transform from "../src/transform.ts";

test("graded output excludes installed dependencies but includes deliverables", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-transform-"));

  try {
    const workdir = path.join(dir, "workdir");
    fs.mkdirSync(path.join(workdir, "node_modules", "package"), { recursive: true });
    fs.writeFileSync(path.join(workdir, "node_modules", "package", "index.js"), "dependency");
    recordInstalled(workdir);
    fs.writeFileSync(path.join(workdir, "answer.txt"), "BLUE-ORBIT");
    const manifest = path.join(dir, "manifest.json");
    fs.writeFileSync(manifest, "{}");

    const output = transform("done", { vars: { workdir, manifest } });
    assert.match(output, /OUTPUT FILE: answer.txt/);
    assert.match(output, /BLUE-ORBIT/);
    assert.doesNotMatch(output, /node_modules|dependency/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("graded output skips tool caches the agent's commands create", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-transform-"));

  try {
    const workdir = path.join(dir, "workdir");

    for (const cache of [".cache/npm/_cacache", ".npm/_logs", ".pnpm-store/v10"]) {
      fs.mkdirSync(path.join(workdir, cache), { recursive: true });
      fs.writeFileSync(path.join(workdir, cache, "entry"), "CACHE-BLOB".repeat(10_000));
    }

    recordInstalled(workdir);
    fs.writeFileSync(path.join(workdir, "eslint.config.js"), "export default [];");
    fs.writeFileSync(path.join(workdir, ".opencode"), "a file, nothing was installed");
    const manifest = path.join(dir, "manifest.json");
    fs.writeFileSync(manifest, "{}");

    const output = transform("done", { vars: { workdir, manifest } });
    assert.match(output, /OUTPUT FILE: eslint.config.js/);
    assert.match(output, /OUTPUT FILE: \.opencode ===/);
    assert.doesNotMatch(output, /CACHE-BLOB|TRUNCATED/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("graded output skips installed skills and shows a new one beside them", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-transform-"));

  try {
    const workdir = path.join(dir, "workdir");
    fs.mkdirSync(path.join(workdir, ".opencode", "skills", "demo"), { recursive: true });
    fs.writeFileSync(
      path.join(workdir, ".opencode", "skills", "demo", "SKILL.md"),
      "INSTALLED-SKILL-CONTENT",
    );
    recordInstalled(workdir);
    fs.mkdirSync(path.join(workdir, ".opencode", "skills", "verify-ui"));
    fs.writeFileSync(path.join(workdir, ".opencode/skills/verify-ui/SKILL.md"), "RESULT");
    const manifest = path.join(dir, "manifest.json");
    fs.writeFileSync(manifest, "{}");

    const output = transform("done", { vars: { workdir, manifest } });
    assert.match(output, /OUTPUT FILE: \.opencode\/skills\/verify-ui\/SKILL\.md/);
    assert.match(output, /RESULT/);
    assert.doesNotMatch(output, /skills\/demo|INSTALLED-SKILL-CONTENT/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("graded output refuses a manifest that is not a path map", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-manifest-"));

  try {
    const workdir = path.join(dir, "workdir");
    fs.mkdirSync(workdir, { recursive: true });
    recordInstalled(workdir);
    const manifest = path.join(dir, "manifest.json");
    fs.writeFileSync(manifest, JSON.stringify({ "note.md": 1 }));
    assert.throws(() => transform("done", { vars: { workdir, manifest } }), /manifest/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("graded output refuses a malformed installed list", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-installed-"));

  try {
    const workdir = path.join(dir, "workdir");
    fs.mkdirSync(workdir, { recursive: true });
    fs.writeFileSync(path.join(dir, "installed.json"), JSON.stringify({ ".opencode": true }));
    assert.throws(() => installedOnly(workdir), /installed\.json/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
