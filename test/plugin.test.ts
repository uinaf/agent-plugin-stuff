import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vite-plus/test";
import { lintPlugin } from "../src/plugin.ts";

const bin = path.join(import.meta.dirname, "..", "src", "plugincheck.ts");

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plugincheck-test-"));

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

function createCleanPlugin(dir: string): void {
  const body = "## Style\n\n- Crisp.\n";
  writeFile(dir, "plugin.json", JSON.stringify({ name: "demo", description: "Demo plugin" }));
  writeFile(
    dir,
    ".claude-plugin/plugin.json",
    JSON.stringify({ name: "demo", description: "Demo plugin" }),
  );
  writeFile(
    dir,
    "mcp.json",
    JSON.stringify({
      mcpServers: {
        executor: { type: "streamable-http", url: "https://example.com/mcp" },
      },
    }),
  );
  writeFile(
    dir,
    ".mcp.json",
    JSON.stringify({
      mcpServers: {
        executor: { type: "http", url: "https://example.com/mcp" },
      },
    }),
  );
  writeFile(dir, "rules/style.md", `---\ntrigger: always_on\n---\n\n${body}`);
  writeFile(
    dir,
    "skills/hello/SKILL.md",
    "---\nname: hello\ndescription: Say hello\n---\n\nHello.\n",
  );
}

test("lintPlugin: clean multi-harness plugin passes all checks", () => {
  withTempDir((dir) => {
    createCleanPlugin(dir);

    const clean = { errors: [], skillsCount: 1, rulesCount: 1, manifestsCount: 2, mcpCount: 2 };

    assert.deepEqual(lintPlugin(dir), clean);
    assert.deepEqual(lintPlugin(dir, { alwaysOn: true }), clean);
  });
});

test("lintPlugin: rejects a .cursor-plugin manifest and .mdc rules", () => {
  withTempDir((dir) => {
    createCleanPlugin(dir);
    writeFile(
      dir,
      ".cursor-plugin/plugin.json",
      JSON.stringify({ name: "other", description: "Other", rules: ["rules/style.mdc"] }),
    );
    writeFile(
      dir,
      "rules/style.mdc",
      "---\ndescription: Style\nalwaysApply: true\n---\n\nStyle.\n",
    );

    assert.deepEqual(lintPlugin(dir), {
      errors: [
        ".cursor-plugin/plugin.json: unsupported manifest; delete it",
        "rules/style.mdc: .mdc rules are unsupported; keep the rule in rules/style.md and delete this file",
      ],
      skillsCount: 1,
      rulesCount: 1,
      manifestsCount: 2,
      mcpCount: 2,
    });
  });
});

test("lintPlugin: catches manifest name mismatch across harnesses", () => {
  withTempDir((dir) => {
    createCleanPlugin(dir);
    writeFile(
      dir,
      ".claude-plugin/plugin.json",
      JSON.stringify({ name: "other", description: "Demo plugin" }),
    );

    const report = lintPlugin(dir);
    assert.ok(
      report.errors.some((e) => e.includes('.claude-plugin/plugin.json: name "other" differs')),
    );
  });
});

test("lintPlugin: catches manifest description mismatch across harnesses", () => {
  withTempDir((dir) => {
    createCleanPlugin(dir);
    writeFile(
      dir,
      ".claude-plugin/plugin.json",
      JSON.stringify({ name: "demo", description: "Stale description" }),
    );

    const report = lintPlugin(dir);
    assert.ok(
      report.errors.some((e) =>
        e.includes(".claude-plugin/plugin.json: description differs from plugin.json"),
      ),
    );
  });
});

test("lintPlugin: catches MCP URL drift between mcp.json and .mcp.json", () => {
  withTempDir((dir) => {
    createCleanPlugin(dir);
    writeFile(
      dir,
      ".mcp.json",
      JSON.stringify({
        mcpServers: {
          executor: { type: "http", url: "https://other.example.com/mcp" },
        },
      }),
    );

    const report = lintPlugin(dir);
    assert.ok(report.errors.some((e) => e.includes(".mcp.json: mcpServers.executor differs")));
  });
});

test("lintPlugin: catches missing server key between mcp.json and .mcp.json", () => {
  withTempDir((dir) => {
    createCleanPlugin(dir);
    writeFile(dir, ".mcp.json", JSON.stringify({ mcpServers: {} }));

    const report = lintPlugin(dir);
    assert.ok(report.errors.some((e) => e.includes(".mcp.json: mcpServers keys")));
  });
});

test("plugincheck CLI exits 0 on clean plugin and 1 on broken plugin", () => {
  withTempDir((dir) => {
    createCleanPlugin(dir);

    const ok = spawnSync(process.execPath, [bin, dir], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(
      ok.stdout,
      /plugin lint: 1 skill\(s\), 1 rule\(s\), 2 manifest\(s\), 2 mcp config\(s\) clean/,
    );

    writeFile(dir, ".mcp.json", JSON.stringify({ mcpServers: {} }));
    const bad = spawnSync(process.execPath, [bin, "lint", "--root", dir], { encoding: "utf8" });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /mcpServers keys/);
  });
});

test("plugincheck CLI applies --always-on", () => {
  withTempDir((dir) => {
    createCleanPlugin(dir);
    writeFile(dir, "rules/style.md", "---\ntrigger: manual\n---\n\nStyle.\n");

    const loose = spawnSync(process.execPath, [bin, dir], { encoding: "utf8" });
    assert.equal(loose.status, 0, loose.stderr);

    const strict = spawnSync(process.execPath, [bin, dir, "--always-on"], { encoding: "utf8" });
    assert.equal(strict.status, 1);
    assert.match(strict.stderr, /rules\/style\.md: trigger must be always_on/);
  });
});
