import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export default function testInstalled(consumer, run) {
  mkdirSync(join(consumer, "rules"), { recursive: true });
  mkdirSync(join(consumer, "skills/example"), { recursive: true });
  writeFileSync(join(consumer, "rules/example.md"), "Check the build.\n");
  writeFileSync(
    join(consumer, "skills/example/SKILL.md"),
    "---\nname: example\ndescription: Check the build when asked to verify a release.\n---\nRun the build.\n",
  );
  assert.match(run("plugincheck"), /\b1 skill.*\b1 rule/);
  assert.match(run("rulecheck"), /\b1 rule/);
  assert.match(run("skillcheck", "lint"), /\b1 package/);
}
