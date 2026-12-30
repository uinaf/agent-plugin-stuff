#!/usr/bin/env node

import fs from "node:fs";
import { resolveLintRoot } from "./cli.ts";
import { lintPlugin } from "./plugin.ts";

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

export function runPlugincheck(argv: Array<string>): void {
  const rest = argv[0] === "lint" ? argv.slice(1) : argv;
  const report = lintPlugin(resolveLintRoot(rest, "plugincheck [lint]"));

  if (report.errors.length > 0) {
    for (const e of report.errors) {
      console.error(e);
    }

    console.error(`plugin lint: ${report.errors.length} error(s)`);
    process.exit(1);
  }

  console.log(
    `plugin lint: ${report.skillsCount} skill(s), ${report.rulesCount} rule(s), ${report.manifestsCount} manifest(s), ${report.mcpCount} mcp config(s) clean`,
  );
}

function isMainModule(): boolean {
  const entry = process.argv[1];

  if (entry === undefined) {
    return false;
  }

  try {
    return fs.realpathSync(entry) === fs.realpathSync(import.meta.filename);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    runPlugincheck(process.argv.slice(2));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}
