import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "vite-plus/test";

const root = path.join(import.meta.dirname, "..");

function run(command: string, args: Array<string>, cwd: string, env = process.env) {
  return spawnSync(command, args, { cwd, encoding: "utf8", env });
}

test("packed CLI installs without eval peers, lints, and names missing peers", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(pkg.dependencies, undefined);

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "skillcheck-consumer-"));

  try {
    const packed = run("npm", ["pack", "--ignore-scripts", "--pack-destination", temp], root);
    assert.equal(packed.status, 0, packed.stderr);

    const tarballs = fs.readdirSync(temp).filter((file) => file.endsWith(".tgz"));
    assert.equal(tarballs.length, 1);
    const tarball = path.join(temp, tarballs[0]);
    const consumer = path.join(temp, "consumer");
    fs.mkdirSync(consumer);
    fs.writeFileSync(path.join(consumer, "package.json"), '{"private":true}');

    const installed = run(
      "npm",
      ["install", "--ignore-scripts", "--no-audit", "--no-fund", tarball],
      consumer,
    );

    assert.equal(installed.status, 0, installed.stderr);
    assert.equal(fs.existsSync(path.join(consumer, "node_modules", "promptfoo")), false);

    const linted = run(
      path.join(consumer, "node_modules", ".bin", "skillcheck"),
      ["lint", path.join(root, "test", "fixtures", "clean")],
      consumer,
    );

    assert.equal(linted.status, 0, linted.stderr);
    assert.match(linted.stdout, /skill lint: 2 package\(s\) clean/);

    const ruleChecked = run(
      path.join(consumer, "node_modules", ".bin", "rulecheck"),
      [path.join(root, "test", "fixtures", "clean")],
      consumer,
    );

    assert.equal(ruleChecked.status, 0, ruleChecked.stderr);
    assert.match(ruleChecked.stdout, /rule lint: 0 rule\(s\) clean/);

    const pluginChecked = run(
      path.join(consumer, "node_modules", ".bin", "plugincheck"),
      [path.join(root, "test", "fixtures", "clean")],
      consumer,
    );

    assert.equal(pluginChecked.status, 0, pluginChecked.stderr);
    assert.match(pluginChecked.stdout, /plugin lint: 2 skill\(s\), 0 rule\(s\)/);

    const preflight = run(
      path.join(consumer, "node_modules", ".bin", "skillcheck"),
      ["run", "missing-scenario", "--harness", "grok"],
      consumer,
      { ...process.env, ANTHROPIC_API_KEY: "" },
    );

    assert.equal(preflight.status, 2, preflight.stderr);
    assert.match(
      preflight.stderr,
      /^missing eval package\(s\): promptfoo, @anthropic-ai\/claude-agent-sdk$/m,
    );

    for (const entry of ["transform.js", "skill-evidence.js", "rulecheck.js", "plugincheck.js"]) {
      assert.ok(
        fs.existsSync(path.join(consumer, "node_modules/@uinaf/agent-plugin-stuff/dist", entry)),
        `packed dist is missing ${entry}`,
      );
    }

    const grokProviderPath = path.join(
      consumer,
      "node_modules/@uinaf/agent-plugin-stuff/dist/grok-provider.js",
    );

    assert.ok(fs.existsSync(grokProviderPath));
    const fake = path.join(temp, "fake-grok");
    fs.writeFileSync(
      fake,
      `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({type:'text',data:'packaged fixture'})+'\\n'+JSON.stringify({type:'end',stopReason:'end_turn'})+'\\n');\n`,
    );
    fs.chmodSync(fake, 0o755);

    const evaluated = run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import Provider from ${JSON.stringify(pathToFileURL(grokProviderPath).href)}; const response = await new Provider({config:{working_dir:${JSON.stringify(temp)},skill:'demo',command:${JSON.stringify(fake)}}}).callApi('task'); process.stdout.write(JSON.stringify(response));`,
      ],
      consumer,
    );

    assert.equal(evaluated.status, 0, evaluated.stderr);
    assert.deepEqual(JSON.parse(evaluated.stdout), {
      output: "packaged fixture",
      metadata: { skillCalls: [] },
    });
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}, 20_000);
