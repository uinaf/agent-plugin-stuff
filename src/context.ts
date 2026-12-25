import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hasFolder, readTree } from "./tree.ts";
import type { TreeFile } from "./tree.ts";

export interface Context {
  name: string;
  sha: string;
  files: Array<TreeFile>;
  rules: Array<string>;
  skills: Array<string>;
}

export const NO_CONTEXT = "none";

const RULE = /^rules\/(?:[^./][^/]*\/)*[^./][^/]*\.md$/;
const SKILL_FILE = /^skills\/([^./][^/]*)\/./;

// SAFETY: OpenCode reads the path of an instruction as a glob and substitutes {env:NAME}; a rule it cannot find is dropped without an error.
const UNLOADABLE = /[*?[\]{}\\]|[+@!]\(/;

function contentHash(files: Array<TreeFile>): string {
  const hash = createHash("sha256");

  for (const { file, content, mode } of files) {
    const digest = createHash("sha256").update(content).digest("hex");
    hash.update(`${JSON.stringify([file, (mode & 0o111) !== 0, digest])}\n`);
  }

  return hash.digest("hex");
}

function contextOf(name: string, files: Array<TreeFile>): Context {
  return {
    name,
    sha: contentHash(files),
    files,
    rules: files.flatMap(({ file }) => (RULE.test(file) ? [file] : [])),
    skills: [...new Set(files.flatMap(({ file }) => file.match(SKILL_FILE)?.[1] ?? []))],
  };
}

export function loadContext(value: string): Context {
  if (value === NO_CONTEXT) {
    return contextOf(NO_CONTEXT, []);
  }

  if (value === "") {
    throw new Error("--context needs a plugin folder or none");
  }

  const dir = path.resolve(value);
  const name = path.basename(dir);

  if (fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new Error(`--context ${value} is not a folder`);
  }

  if (name === NO_CONTEXT) {
    throw new Error(`--context ${value}: results of this folder would be filed as no context`);
  }

  const context = contextOf(
    name,
    ["rules", "skills"]
      .filter((part) => hasFolder(path.join(dir, part), `--context ${value}: ${part}/`))
      .flatMap((part) =>
        readTree(path.join(dir, part), `--context ${value}`).map((entry) => ({
          ...entry,
          file: `${part}/${entry.file}`,
        })),
      )
      .filter(({ file }) => RULE.test(file) || SKILL_FILE.test(file)),
  );

  if (context.files.length === 0) {
    throw new Error(`--context ${value} ships neither rules/**/*.md nor skills/<id>/`);
  }

  const unloadable = context.rules.find((file) => UNLOADABLE.test(file));

  if (unloadable !== undefined) {
    throw new Error(
      `--context ${value}: OpenCode cannot load a rule with this name: ${unloadable}`,
    );
  }

  return context;
}
