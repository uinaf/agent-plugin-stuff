import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Context } from "./context.ts";
import { get, isArray, isRecord, parseJson } from "./json.ts";
import type { OpencodeOptions } from "./opencode-provider.ts";
import { createRepository, hideFromGit, recordStart, runSetup } from "./repository.ts";
import {
  giveToAgent,
  INSTALL_ROOT,
  installedOnly,
  openToAgent,
  recordInstalled,
  SKIPPED_DIRS,
} from "./sandbox.ts";
import { hasFolder, readTree, writeTree } from "./tree.ts";

export const FILE_BLOCK = /^=+ FILE: (.+?) =+\n([\s\S]*?)\n=+ END FILE =+$/gm;

export const PASS_THRESHOLD = 0.7;

export interface ChecklistItem {
  name: string;
  max_score: number;
  required?: boolean;
  description?: string;
  run?: string;
  protected?: Array<string>;
}

export type SkillUse = "required" | "optional" | "forbidden";

export interface Criteria {
  type: string;
  context?: string;
  skill_use?: SkillUse;
  install?: Array<string> | "all";
  checklist: Array<ChecklistItem>;
}

interface SkillPlace {
  skill: string;
  scenario: string;
  skillDir: string;
}

interface BehaviorPlace {
  topic: string;
  scenario: string;
}

interface ScenarioFiles {
  task: string;
  files: Array<{ name: string; content: string }>;
  repository?: string;
  setup?: string;
  bin?: string;
  criteria: Criteria;
}

export interface SkillScenario extends SkillPlace, ScenarioFiles {
  alternatives: Array<string>;
}

export interface BehaviorScenario extends BehaviorPlace, ScenarioFiles {}

export type Scenario = SkillScenario | BehaviorScenario;

export interface RunOptions {
  agent: string;
  judge: string;
  config: string;
  control?: boolean;
  invocation?: Invocation;
  context?: Context;
  trials?: number;
}

export type Invocation = "named" | "auto";

export type Variant = "control" | Invocation;

export interface TrialDir {
  workdir: string;
  manifestPath: string;
  bin?: string;
  instructions?: Array<string>;
}

export interface RunPaths {
  scratchDir: string;
  transformPath: string;
  providerPath: string;
  skillEvidencePath: string;
  runCheckPath: string;
}

export function locate(scenarioDir: string): SkillPlace | BehaviorPlace {
  const m = path.resolve(scenarioDir).match(/^(.*)\/(evals|behaviors)\/([^/]+)\/([^/]+)$/);

  if (!m) {
    throw new Error(
      `not a scenario dir (want <root>/evals/<skill>/<scenario> or <root>/behaviors/<topic>/<scenario>): ${scenarioDir}`,
    );
  }

  const [, base, tree, group, scenario] = m;

  return tree === "behaviors"
    ? { topic: group, scenario }
    : { skill: group, scenario, skillDir: path.join(base, "skills", group) };
}

const subdirs = (dir: string): Array<string> =>
  fs.existsSync(dir)
    ? fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => path.join(dir, e.name))
    : [];

export function scenarioDirs(root: string): Array<string> {
  return [root, ...subdirs(path.join(root, "cli"))]
    .flatMap((base) => subdirs(path.join(base, "evals")).flatMap(subdirs))
    .sort();
}

export function behaviorDirs(root: string): Array<string> {
  return subdirs(path.join(root, "behaviors")).flatMap(subdirs).sort();
}

export function loadScenario(scenarioDir: string): Scenario {
  const place = locate(scenarioDir);

  if ("skill" in place && !fs.existsSync(path.join(place.skillDir, "SKILL.md"))) {
    throw new Error(
      `no skill for this scenario: ${path.join(place.skillDir, "SKILL.md")} is missing`,
    );
  }

  const taskMd = fs.readFileSync(path.join(scenarioDir, "task.md"), "utf8");
  let parsed: { criteria: Criteria; alternatives: Array<string> };

  try {
    parsed = parseCriteria(scenarioDir);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${path.join(scenarioDir, "criteria.json")}: ${message}`, { cause: error });
  }

  const { criteria, alternatives } = parsed;

  const files: Scenario["files"] = [];

  const task = taskMd.replaceAll(FILE_BLOCK, (_, name: string, content: string) => {
    files.push({ name: name.trim(), content: content + "\n" });

    return `(Input file \`${name.trim()}\` is available in your working directory.)`;
  });

  const repository = path.join(scenarioDir, "workdir");
  const setup = path.join(scenarioDir, "setup.sh");
  const bin = path.join(scenarioDir, "bin");

  const loaded: ScenarioFiles = {
    task,
    files,
    ...(hasFolder(repository, "workdir/") ? { repository } : {}),
    ...(fs.existsSync(setup) ? { setup: fs.readFileSync(setup, "utf8") } : {}),
    ...(hasFolder(bin, "bin/") ? { bin } : {}),
    criteria,
  };

  return "skill" in place ? { ...place, alternatives, ...loaded } : { ...place, ...loaded };
}

function decodeItem(item: unknown, label: string): ChecklistItem {
  const runValue = get(item, "run");
  const descriptionValue = get(item, "description");

  if (runValue !== undefined && descriptionValue !== undefined) {
    throw new Error(`${label} needs a description for the judge or a command to run, not both`);
  }

  const name = get(item, "name");

  if (typeof name !== "string" || name.trim() === "") {
    throw new Error(`${label}.name must be a non-empty string`);
  }

  let description: string | undefined;
  let run: string | undefined;

  if (runValue === undefined) {
    if (typeof descriptionValue !== "string" || descriptionValue.trim() === "") {
      throw new Error(`${label}.description must be a non-empty string`);
    }

    description = descriptionValue;
  } else {
    if (typeof runValue !== "string" || runValue.trim() === "") {
      throw new Error(`${label}.run must be a non-empty string`);
    }

    run = runValue;
  }

  const maxScore = get(item, "max_score");

  if (typeof maxScore !== "number" || !Number.isFinite(maxScore) || maxScore <= 0) {
    throw new Error(`${label}.max_score must be a positive number`);
  }

  const required = get(item, "required");

  if (required !== undefined && typeof required !== "boolean") {
    throw new Error(`${label}.required must be true or false`);
  }

  const files = get(item, "protected");
  let protectedPaths: Array<string> | undefined;

  if (files !== undefined) {
    if (run === undefined) {
      throw new Error(`${label}.protected needs a command to run`);
    }

    if (!isArray(files)) {
      throw new Error(`${label}.protected must list paths inside workdir/`);
    }

    const paths: Array<string> = [];

    for (const file of files) {
      if (typeof file !== "string" || !isInside(file)) {
        throw new Error(`${label}.protected must list paths inside workdir/`);
      }

      paths.push(file);
    }

    protectedPaths = paths;
  }

  return {
    name,
    max_score: maxScore,
    ...(description === undefined ? {} : { description }),
    ...(run === undefined ? {} : { run }),
    ...(required === undefined ? {} : { required }),
    ...(protectedPaths === undefined ? {} : { protected: protectedPaths }),
  };
}

function isInside(file: string): boolean {
  const [first] = path.posix.normalize(file).split("/");

  return !["", ".", "..", ".git"].includes(first);
}

export function parseCriteria(scenarioDir: string): {
  criteria: Criteria;
  alternatives: Array<string>;
} {
  const text = fs.readFileSync(path.join(scenarioDir, "criteria.json"), "utf8");
  let raw: unknown;

  try {
    raw = parseJson(text);
  } catch (error) {
    throw new Error(`not valid JSON: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }

  if (!isRecord(raw)) {
    throw new Error("must be a JSON object");
  }

  if (raw.type !== "weighted_checklist") {
    throw new Error(`type must be "weighted_checklist", got ${JSON.stringify(raw.type)}`);
  }

  if (!isArray(raw.checklist) || raw.checklist.length === 0) {
    throw new Error("checklist must be a non-empty array");
  }

  const skillUse = raw.skill_use;

  if (
    skillUse !== undefined &&
    skillUse !== "required" &&
    skillUse !== "optional" &&
    skillUse !== "forbidden"
  ) {
    throw new Error(`skill_use must be "required", "optional", or "forbidden"`);
  }

  const context = raw.context;

  if (context !== undefined && typeof context !== "string") {
    throw new Error("context must be a string");
  }

  const checklist: Array<ChecklistItem> = [];

  for (const [i, item] of raw.checklist.entries()) {
    checklist.push(decodeItem(item, `checklist[${i}]`));
  }

  const base: Criteria = {
    type: "weighted_checklist",
    ...(context === undefined ? {} : { context }),
    ...(skillUse === undefined ? {} : { skill_use: skillUse }),
    checklist,
  };

  const place = locate(scenarioDir);

  if ("skill" in place) {
    const resolved = resolveInstall(place.skillDir, raw.install);

    return {
      criteria: resolved.install === undefined ? base : { ...base, install: resolved.install },
      alternatives: resolved.alternatives,
    };
  }

  for (const key of ["skill_use", "invocation", "install"]) {
    if (key in raw) {
      throw new Error(`${key} is for skill scenarios; a behavior scenario tests no skill`);
    }
  }

  return { criteria: base, alternatives: [] };
}

function resolveInstall(
  skillDir: string,
  install: unknown,
): { alternatives: Array<string>; install: Criteria["install"] | undefined } {
  if (install === undefined) {
    return { alternatives: [], install: undefined };
  }

  const skillsRoot = path.dirname(skillDir);
  const self = path.basename(skillDir);

  // SAFETY: alternatives must be real directories; a symlink could alias the skill under test or escape the root.
  const isOther = (name: string): boolean => {
    const dir = path.join(skillsRoot, name);
    const md = path.join(dir, "SKILL.md");

    return (
      name !== self &&
      !name.startsWith(".") &&
      fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true &&
      fs.lstatSync(md, { throwIfNoEntry: false })?.isFile() === true
    );
  };

  if (install === "all") {
    const all = fs
      .readdirSync(skillsRoot)
      .filter((name) => isOther(name) && !isHiddenAt(path.join(skillsRoot, name)))
      .sort();

    if (all.length === 0) {
      throw new Error(`install "all" finds no other model-invocable skill`);
    }

    return { alternatives: all, install: "all" };
  }

  if (!isArray(install) || install.length === 0) {
    throw new Error(`install must be "all" or a non-empty list of skills`);
  }

  const names: Array<string> = [];

  for (const name of install) {
    if (typeof name !== "string" || name.includes("/") || !isOther(name)) {
      throw new Error(`install names ${JSON.stringify(name)}, not another skill under the root`);
    }

    names.push(name);
  }

  return { alternatives: [...new Set(names)].sort(), install: names };
}

const digest = (value: string): string =>
  createHash("sha256").update(value).digest("hex").slice(0, 12);

export function variantFor(
  scenarioDir: string,
  opts: Pick<RunOptions, "control" | "invocation" | "context">,
): string {
  const place = locate(scenarioDir);

  if ("topic" in place) {
    if (opts.context === undefined) {
      throw new Error("a behavior scenario needs --context, a plugin folder or none");
    }

    return opts.context.name;
  }

  if (opts.context !== undefined) {
    throw new Error("--context is for scenarios in behaviors/; this one tests a skill");
  }

  if (opts.control) {
    return "control";
  }

  if (opts.invocation !== undefined) {
    return opts.invocation;
  }

  return isHiddenAt(place.skillDir) ? "named" : "auto";
}

export function skipReason(scenarioDir: string, variant: string): string | undefined {
  if ("topic" in locate(scenarioDir)) {
    return undefined;
  }

  const { skill_use: skillUse, install } = parseCriteria(scenarioDir).criteria;

  return variant === "named" && (skillUse === "forbidden" || install !== undefined)
    ? "tests whether the model picks the skill, so it runs only with --invocation auto"
    : undefined;
}

export function runNameFor(scenarioDir: string, agent: string, variant: string): string {
  const place = locate(scenarioDir);
  const group = "topic" in place ? ["behaviors", place.topic] : [place.skill];
  const identity = [...group, place.scenario, agent, variant];

  const readable = identity.map((part) => part.replaceAll(/[^A-Za-z0-9._-]+/g, "-")).join("--");

  return `${readable.slice(0, 200)}--${digest(JSON.stringify(identity))}`;
}

function frontmatterRange(text: string): [number, number] | null {
  const lines = text.split("\n");

  if (lines[0] !== "---") {
    return null;
  }

  const close = lines.indexOf("---", 1);

  return close === -1 ? null : [1, close];
}

function isHiddenAt(skillDir: string): boolean {
  const skillMd = path.join(skillDir, "SKILL.md");

  return fs.existsSync(skillMd) && isHiddenSkill(fs.readFileSync(skillMd, "utf8"));
}

export function isHiddenSkill(skillMd: string): boolean {
  const range = frontmatterRange(skillMd);

  if (!range) {
    return false;
  }

  return skillMd
    .split("\n")
    .slice(range[0], range[1])
    .some((l) => l.startsWith("disable-model-invocation:"));
}

export function stripHiddenFlag(skillMd: string): string {
  const range = frontmatterRange(skillMd);

  if (!range) {
    return skillMd;
  }

  const lines = skillMd.split("\n");

  const kept = lines.filter(
    (l, i) => !(i >= range[0] && i < range[1] && l.startsWith("disable-model-invocation:")),
  );

  return kept.join("\n");
}

const MARKDOWN_LINK = /\]\(\s*<([^>]+)>|\]\(\s*([^)\s]+)|^ {0,3}\[[^\]]+\]:\s*<?([^\s>]+)/gm;

export function linkedSiblings(skillDir: string): Array<string> {
  const skillsRoot = path.dirname(skillDir);
  const realRoot = fs.realpathSync(skillsRoot);
  const realSelf = fs.realpathSync(skillDir);
  const self = path.basename(skillDir);
  const found = new Set([self]);
  const pending = [skillDir];

  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const file of skillMarkdown(dir)) {
      for (const m of fs.readFileSync(file, "utf8").matchAll(MARKDOWN_LINK)) {
        const href = m[1] ?? m[2] ?? m[3];

        if (href.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(href)) {
          continue;
        }

        const target = path.resolve(path.dirname(file), href.split("#")[0]);
        const rel = path.relative(skillsRoot, target);
        const name = rel.split(path.sep)[0];

        if (name === "" || name === ".." || path.isAbsolute(rel) || found.has(name)) {
          continue;
        }

        if (!fs.existsSync(path.join(skillsRoot, name, "SKILL.md"))) {
          continue;
        }

        // SAFETY: a symlinked sibling must not pull in a tree from outside the root or alias the skill itself.
        const real = fs.realpathSync(path.join(skillsRoot, name));

        if (path.dirname(real) !== realRoot || real === realSelf) {
          continue;
        }

        found.add(name);
        pending.push(path.join(skillsRoot, name));
      }
    }
  }

  found.delete(self);

  return [...found].sort();
}

function skillMarkdown(dir: string): Array<string> {
  const out: Array<string> = [];

  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);

      if (e.isDirectory()) {
        walk(p);
      } else if (e.isFile() && e.name.endsWith(".md")) {
        out.push(p);
      }
    }
  };

  walk(dir);

  return out;
}

const RESERVED = new Set([INSTALL_ROOT, "node_modules", "opencode.json", "opencode.jsonc"]);

function skillIdOf(file: string): string | undefined {
  const [, id] =
    file.match(/^\.(?:claude|agents)\/skills\/(?:.+\/)?([^/]+)\/SKILL\.md$/) ??
    file.match(/^\.(?:claude|agents)\/skills\/([^/]+)\.md$/) ??
    [];

  return id;
}

// SAFETY: a fixture must not reach what OpenCode loads as settings, or stand in for a skill under test, above all in a control.
function assertFixture(file: string, skills: Array<string>): void {
  if (RESERVED.has(file.split("/")[0]) || file.split("/").includes(".git")) {
    throw new Error(`starting file targets a reserved path: ${file}`);
  }

  const id = skillIdOf(file);

  if (id !== undefined && skills.includes(id)) {
    throw new Error(`starting file ${file} has the ID of the installed skill ${id}`);
  }
}

export function installedSkills(
  s: Pick<SkillScenario, "skillDir" | "alternatives">,
): Array<string> {
  const skillsRoot = path.dirname(s.skillDir);

  return [
    ...new Set(
      [s.skillDir, ...s.alternatives.map((name) => path.join(skillsRoot, name))].flatMap((dir) => [
        path.basename(dir),
        ...linkedSiblings(dir),
      ]),
    ),
  ];
}

const skillIds = (s: Scenario, context: Context | undefined): Array<string> =>
  "skill" in s ? installedSkills(s) : (context?.skills ?? []);

export function assertStart(s: Scenario, context?: Context): void {
  const skills = skillIds(s, context);

  for (const e of s.bin === undefined ? [] : treeOf(s.bin)) {
    if (e.isLink) {
      throw new Error(`bin/ contains a symbolic link: ${e.file}`);
    }
  }

  if (s.repository !== undefined && s.files.length > 0) {
    throw new Error("a scenario starts from workdir/ or from FILE blocks, not from both");
  }

  const seen = new Set<string>();

  for (const { name } of s.files) {
    const file = path.posix.normalize(name);

    if (file === "." || file === ".." || file.startsWith("../") || path.isAbsolute(file)) {
      throw new Error(`embedded file escapes workdir: ${name}`);
    }

    assertFixture(file, skills);

    if (seen.has(file)) {
      throw new Error(`duplicate embedded file: ${name}`);
    }

    seen.add(file);
  }

  if (s.repository === undefined) {
    if (s.setup !== undefined) {
      throw new Error("setup.sh needs a workdir/ to run in");
    }

    if (protectedPaths(s).length > 0) {
      throw new Error("protected needs a workdir/ to restore files from");
    }

    return;
  }

  for (const file of s.setup === undefined ? protectedPaths(s) : []) {
    if (!fs.existsSync(path.join(s.repository, file))) {
      throw new Error(`protected path is not in workdir/: ${file}`);
    }
  }

  for (const e of treeOf(s.repository)) {
    // SAFETY: a link could reach the criteria or carry the agent's writes out of the workdir.
    if (e.isLink) {
      throw new Error(`workdir/ contains a symbolic link: ${e.file}`);
    }

    assertFixture(e.file, skills);
  }
}

const protectedPaths = (s: Scenario): Array<string> =>
  s.criteria.checklist.flatMap((item) => item.protected ?? []);

const treeOf = (dir: string): Array<{ file: string; isLink: boolean }> =>
  fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map((e) => ({
    file: path.relative(dir, path.join(e.parentPath, e.name)),
    isLink: e.isSymbolicLink(),
  }));

export const MISPLACED_EVALS = "scenarios live in evals/<skill>/<scenario>/, not in the skill";

const SKILL_ROOT = path.join(INSTALL_ROOT, "skills");

function installSkills(s: SkillScenario, workdir: string, variant: string): void {
  const skillsRoot = path.dirname(s.skillDir);

  for (const name of variant === "control" ? [] : installedSkills(s)) {
    const from = fs.realpathSync(path.join(skillsRoot, name));

    // SAFETY: the agent must not find grading criteria beside the skill.
    if (fs.existsSync(path.join(from, "evals"))) {
      throw new Error(`${path.join(from, "evals")}: ${MISPLACED_EVALS}`);
    }

    writeTree(readTree(from, "skill"), path.join(workdir, SKILL_ROOT, name));
  }

  for (const listed of variant === "auto" ? [s.skill, ...s.alternatives] : []) {
    const skillMd = path.join(workdir, SKILL_ROOT, listed, "SKILL.md");
    const text = fs.readFileSync(skillMd, "utf8");
    const stripped = stripHiddenFlag(text);

    if (stripped !== text) {
      fs.writeFileSync(skillMd, stripped);
    }
  }
}

function installTools(source: string, bin: string): void {
  fs.mkdirSync(bin);
  writeTree(readTree(source, "bin/"), bin);

  for (const e of [bin, ...treeOf(bin).map(({ file }) => path.join(bin, file))]) {
    // SAFETY: the runner keeps ownership, so in the isolated image the agent can run a fake tool but not replace it.
    fs.chmodSync(e, fs.statSync(e).isDirectory() ? 0o755 : 0o555);
  }
}

export function materialize(
  s: Scenario,
  trialDir: string,
  variant: string,
  context?: Context,
): TrialDir {
  assertStart(s, context);

  const workdir = path.join(trialDir, "workdir");
  const bin = path.join(trialDir, "bin");
  fs.rmSync(trialDir, { recursive: true, force: true });
  fs.mkdirSync(workdir, { recursive: true });
  openToAgent(trialDir);

  if (s.bin !== undefined) {
    installTools(s.bin, bin);
  }

  for (const { name, content } of s.files) {
    const file = path.join(workdir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  if (s.repository !== undefined) {
    fs.cpSync(s.repository, workdir, { recursive: true });
    giveToAgent(workdir);
    createRepository(workdir);

    if (s.setup !== undefined) {
      const skills = skillIds(s, context);
      runSetup(s.setup, workdir);

      for (const { file } of treeOf(workdir)) {
        if (file.split("/")[0] !== ".git") {
          assertFixture(file, skills);
        }
      }
    }

    recordStart(workdir, protectedPaths(s), "skill" in s ? installedSkills(s) : []);
  }

  if ("skill" in s) {
    installSkills(s, workdir, variant);
  } else {
    writeTree(context?.files ?? [], path.join(workdir, INSTALL_ROOT));
  }

  const installed = recordInstalled(workdir);

  if (s.repository !== undefined) {
    hideFromGit(workdir, installed);
  }

  const isInstalled = installedOnly(workdir);
  const manifest: Record<string, string> = {};

  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);

      if (isInstalled(p)) {
        continue;
      }

      if (e.isDirectory()) {
        if (!SKIPPED_DIRS.has(e.name)) {
          walk(p);
        }
      } else {
        manifest[path.relative(workdir, p)] = createHash("sha256")
          .update(fs.readFileSync(p))
          .digest("hex");
      }
    }
  };

  walk(workdir);
  giveToAgent(workdir);
  const manifestPath = path.join(trialDir, "manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });

  return {
    workdir,
    manifestPath,
    ...(s.bin === undefined ? {} : { bin }),
    ...("topic" in s && context !== undefined
      ? { instructions: context.rules.map((file) => path.join(workdir, INSTALL_ROOT, file)) }
      : {}),
  };
}

export function trialLabel(index: number): string {
  return `trial-${index + 1}`;
}

function skillUsed(s: SkillScenario, variant: string, paths: RunPaths): object {
  const use = variant === "control" ? "optional" : (s.criteria.skill_use ?? "required");

  return {
    type: "javascript",
    value: `file://${paths.skillEvidencePath}`,
    metric: "skill-used",
    config: {
      skill: s.skill,
      required: use === "required",
      ...(use === "forbidden" ? { forbidden: true } : {}),
    },
  };
}

export function buildConfig(
  s: Scenario,
  trials: Array<TrialDir>,
  opts: RunOptions,
  paths: RunPaths,
  variant: string,
  judgeDir: string,
  checklistPath: string,
): object {
  const provider = (config: OpencodeOptions) => ({ id: `file://${paths.providerPath}`, config });

  return {
    description: `${"skill" in s ? s.skill : s.topic}/${s.scenario}`,
    prompts: ["{{task}}"],
    providers: trials.map((t, i) => ({
      ...provider({
        role: "agent",
        model: opts.agent,
        config: opts.config,
        dir: path.dirname(t.workdir),
        bin: t.bin,
        instructions: t.instructions,
      }),
      label: trialLabel(i),
    })),
    defaultTest: {
      options: {
        provider: provider({
          role: "judge",
          model: opts.judge,
          config: opts.config,
          dir: judgeDir,
        }),
        transform: `file://${paths.transformPath}`,
      },
    },
    tests: trials.map((t, i) => ({
      description: s.criteria.context,
      providers: [trialLabel(i)],
      vars: {
        task:
          "skill" in s && variant === "named"
            ? `Use the ${s.skill} skill for this task. Read ${SKILL_ROOT}/${s.skill}/SKILL.md in the working directory.\n\n${s.task}`
            : s.task,
        workdir: t.workdir,
        manifest: t.manifestPath,
      },
      assert: [
        {
          type: "assert-set",
          threshold: PASS_THRESHOLD,
          // SAFETY: promptfoo renders templates in what it gets, which would change a command such as "${#list}".
          assert: s.criteria.checklist.map((item, index) => ({
            ...(item.run === undefined
              ? { type: "llm-rubric", value: `${item.name}: ${item.description}` }
              : { type: "javascript", value: `file://${paths.runCheckPath}` }),
            config: {
              ...(item.run === undefined ? {} : { checklist: checklistPath, index }),
              ...(item.required === true ? { required: item.name } : {}),
            },
            weight: item.max_score,
          })),
        },
        ...("skill" in s ? [skillUsed(s, variant, paths)] : []),
      ],
    })),
  };
}

export function resolvePackageDir(pkg: string): string | undefined {
  const require = createRequire(import.meta.url);

  return (require.resolve.paths(pkg) ?? [])
    .map((dir) => path.join(dir, pkg))
    .find((dir) => fs.existsSync(path.join(dir, "package.json")));
}

type GeneratedRun = { name: string; configPath: string; scenario: string; variant: string } & (
  | { skill: string; skill_use: SkillUse }
  | { topic: string }
);

export function generateRun(scenarioDir: string, opts: RunOptions, paths: RunPaths): GeneratedRun {
  const s = loadScenario(scenarioDir);
  const variant = variantFor(scenarioDir, opts);
  const name = runNameFor(scenarioDir, opts.agent, variant);
  // SAFETY: the agent sees its working directory, so the path must not name the skill, the model or a control.
  const runDir = path.join(paths.scratchDir, digest(name));
  fs.rmSync(runDir, { recursive: true, force: true });
  fs.mkdirSync(runDir, { recursive: true });
  [paths.scratchDir, runDir].forEach(openToAgent);

  const trials = Array.from({ length: opts.trials ?? 1 }, (_, i) =>
    materialize(s, path.join(runDir, trialLabel(i)), variant, opts.context),
  );

  const judgeDir = path.join(runDir, "judge");
  fs.mkdirSync(judgeDir, { mode: 0o700 });

  const checklistPath = path.join(runDir, "checklist.json");
  const config = buildConfig(s, trials, opts, paths, variant, judgeDir, checklistPath);
  const configPath = path.join(runDir, "promptfooconfig.json");
  // SAFETY: both carry the grading criteria; the agent must never read them.
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  fs.writeFileSync(checklistPath, JSON.stringify(s.criteria.checklist), { mode: 0o600 });

  const run = { name, configPath, scenario: s.scenario, variant };

  return "skill" in s
    ? { ...run, skill: s.skill, skill_use: s.criteria.skill_use ?? "required" }
    : { ...run, topic: s.topic };
}
