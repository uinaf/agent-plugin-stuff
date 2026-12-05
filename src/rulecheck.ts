#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { parseArgs, resolveRoot } from "./cli.ts";
import { lintRules } from "./rules.ts";

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

export function runRulecheck(argv: Array<string>): void {
  const rest = argv[0] === "lint" ? argv.slice(1) : argv;
  const { positional, flags } = parseArgs(rest);

  if (positional.length > 1) {
    fail("usage: rulecheck [lint] [<root>] [--root DIR] [--always-on]");
  }

  const root = positional.length === 1 ? path.resolve(positional[0]) : resolveRoot(flags);
  const { errors, count } = lintRules(root, { alwaysOn: flags.has("--always-on") });

  if (errors.length > 0) {
    for (const e of errors) {
      console.error(e);
    }

    console.error(`rule lint: ${errors.length} error(s) across ${count} rule(s)`);
    process.exit(1);
  }

  console.log(`rule lint: ${count} rule(s) clean`);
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
    runRulecheck(process.argv.slice(2));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}
