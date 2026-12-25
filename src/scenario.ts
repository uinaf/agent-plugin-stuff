import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { OpencodeOptions } from "./opencode-provider.ts";
import { createRepository, recordStart, runSetup } from "./repository.ts";
import { giveToAgent, openToAgent, SKIPPED_DIRS } from "./sandbox.ts";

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

export interface Scenario {
  skill: string;
  scenario: string;
  skillDir: string;
  alternatives: Array<string>;
  task: string;
  files: Array<{ name: string; content: string }>;
  repository?: string;
  setup?: string;
  criteria: Criteria;
}

export interface RunOptions {
  agent: string;
  judge: string;
  config: string;
  control?: boolean;
  invocation?: Invocation;
  trials?: number;
}

export type Invocation = "named" | "auto";

export type Variant = "control" | Invocation;

export interface TrialDir {
  workdir: string;
  manifestPath: string;
}

export interface RunPaths {
  scratchDir: string;
  transformPath: string;
  providerPath: string;
  skillEvidencePath: string;
  runCheckPath: string;
}

export function locate(scenarioDir: string): Pick<Scenario, "skill" | "scenario" | "skillDir"> {
  const m = path.resolve(scenarioDir).match(/^(.*)\/evals\/([^/]+)\/([^/]+)$/);

  if (!m) {
    throw new Error(`not a scenario dir (want <root>/evals/<skill>/<scenario>): ${scenarioDir}`);
  }

  return { skill: m[2], scenario: m[3], skillDir: path.join(m[1], "skills", m[2]) };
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

export function loadScenario(scenarioDir: string): Scenario {
  const { skill, scenario, skillDir } = locate(scenarioDir);

  if (!fs.existsSync(path.join(skillDir, "SKILL.md"))) {
    throw new Error(`no skill for this scenario: ${path.join(skillDir, "SKILL.md")} is missing`);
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

  return {
    skill,
    scenario,
    skillDir,
    alternatives,
    task,
    files,
    ...(fs.existsSync(repository) ? { repository } : {}),
    ...(fs.existsSync(setup) ? { setup: fs.readFileSync(setup, "utf8") } : {}),
    criteria,
  };
}

function assertItem(item: Partial<ChecklistItem> | null, label: string): void {
  if (item?.run !== undefined && item.description !== undefined) {
    throw new Error(`${label} needs a description for the judge or a command to run, not both`);
  }

  for (const key of ["name", item?.run === undefined ? "description" : "run"] as const) {
    const value: unknown = item?.[key];

    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`${label}.${key} must be a non-empty string`);
    }
  }

  if (!Number.isFinite(item?.max_score) || Number(item?.max_score) <= 0) {
    throw new Error(`${label}.max_score must be a positive number`);
  }

  if (item?.required !== undefined && typeof item.required !== "boolean") {
    throw new Error(`${label}.required must be true or false`);
  }

  const files: unknown = item?.protected;

  if (files === undefined) {
    return;
  }

  if (item?.run === undefined) {
    throw new Error(`${label}.protected needs a command to run`);
  }

  if (!Array.isArray(files) || files.some((file) => typeof file !== "string" || !isInside(file))) {
    throw new Error(`${label}.protected must list paths inside workdir/`);
  }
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
  let criteria: Criteria;

  try {
    criteria = JSON.parse(text);
  } catch (error) {
    throw new Error(`not valid JSON: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }

  if (typeof criteria !== "object" || criteria === null || Array.isArray(criteria)) {
    throw new Error("must be a JSON object");
  }

  if (criteria.type !== "weighted_checklist") {
    throw new Error(`type must be "weighted_checklist", got ${JSON.stringify(criteria.type)}`);
  }

  if (!Array.isArray(criteria.checklist) || criteria.checklist.length === 0) {
    throw new Error("checklist must be a non-empty array");
  }

  if (
    criteria.skill_use !== undefined &&
    !["required", "optional", "forbidden"].includes(criteria.skill_use)
  ) {
    throw new Error(`skill_use must be "required", "optional", or "forbidden"`);
  }

  for (const [i, item] of criteria.checklist.entries()) {
    assertItem(item, `checklist[${i}]`);
  }

  const alternatives = resolveInstall(locate(scenarioDir).skillDir, criteria.install);

  return { criteria, alternatives };
}

function resolveInstall(skillDir: string, install: Criteria["install"]): Array<string> {
  if (install === undefined) {
    return [];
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

    return all;
  }

  if (!Array.isArray(install) || install.length === 0) {
    throw new Error(`install must be "all" or a non-empty list of skills`);
  }

  for (const name of install) {
    if (typeof name !== "string" || name.includes("/") || !isOther(name)) {
      throw new Error(`install names ${JSON.stringify(name)}, not another skill under the root`);
    }
  }

  return [...new Set(install)].sort();
}

const digest = (value: string): string =>
  createHash("sha256").update(value).digest("hex").slice(0, 12);

export function variantFor(
  scenarioDir: string,
  opts: Pick<RunOptions, "control" | "invocation">,
): Variant {
  if (opts.control) {
    return "control";
  }

  if (opts.invocation !== undefined) {
    return opts.invocation;
  }

  return isHiddenAt(locate(scenarioDir).skillDir) ? "named" : "auto";
}

export function skipReason(scenarioDir: string, variant: Variant): string | undefined {
  const { skill_use: skillUse, install } = parseCriteria(scenarioDir).criteria;

  return variant === "named" && (skillUse === "forbidden" || install !== undefined)
    ? "tests whether the model picks the skill, so it runs only with --invocation auto"
    : undefined;
}

export function runNameFor(scenarioDir: string, agent: string, variant: Variant): string {
  const { skill, scenario } = locate(scenarioDir);
  const identity = [skill, scenario, agent, variant];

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

const RESERVED = new Set([".opencode", "node_modules", "opencode.json", "opencode.jsonc"]);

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

export function installedSkills(s: Pick<Scenario, "skillDir" | "alternatives">): Array<string> {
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

export function assertStart(s: Scenario): void {
  const skills = installedSkills(s);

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

const SKILL_ROOT = path.join(".opencode", "skills");

export function materialize(
  s: Scenario,
  trialDir: string,
  variant: Variant,
): { workdir: string; manifestPath: string } {
  assertStart(s);

  const workdir = path.join(trialDir, "workdir");
  fs.rmSync(trialDir, { recursive: true, force: true });
  fs.mkdirSync(workdir, { recursive: true });
  openToAgent(trialDir);

  for (const { name, content } of s.files) {
    const file = path.join(workdir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  if (s.repository !== undefined) {
    fs.cpSync(s.repository, workdir, { recursive: true });
    const skills = installedSkills(s);
    giveToAgent(workdir);
    createRepository(workdir);

    if (s.setup !== undefined) {
      runSetup(s.setup, workdir);

      for (const { file } of treeOf(workdir)) {
        if (file.split("/")[0] !== ".git") {
          assertFixture(file, skills);
        }
      }
    }

    recordStart(workdir, protectedPaths(s), skills);
  }

  const skillsRoot = path.dirname(s.skillDir);

  for (const name of variant === "control" ? [] : installedSkills(s)) {
    const from = fs.realpathSync(path.join(skillsRoot, name));
    fs.cpSync(from, path.join(workdir, SKILL_ROOT, name), {
      recursive: true,
      filter: (src) => {
        // SAFETY: the agent must not find grading criteria beside the skill.
        if (src === path.join(from, "evals")) {
          throw new Error(`${src}: ${MISPLACED_EVALS}`);
        }

        // SAFETY: cpSync preserves links, which could reach the criteria and write through to the source.
        if (fs.lstatSync(src).isSymbolicLink()) {
          throw new Error(`skill contains a symbolic link: ${src}`);
        }

        return true;
      },
    });
  }

  for (const listed of variant === "auto" ? [s.skill, ...s.alternatives] : []) {
    const skillMd = path.join(workdir, SKILL_ROOT, listed, "SKILL.md");
    const text = fs.readFileSync(skillMd, "utf8");
    const stripped = stripHiddenFlag(text);

    if (stripped !== text) {
      fs.writeFileSync(skillMd, stripped);
    }
  }

  const manifest: Record<string, string> = {};

  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);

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

  return { workdir, manifestPath };
}

export function trialLabel(index: number): string {
  return `trial-${index + 1}`;
}

export function buildConfig(
  s: Scenario,
  trials: Array<TrialDir>,
  opts: RunOptions,
  paths: RunPaths,
  variant: Variant,
  judgeDir: string,
  checklistPath: string,
): object {
  const skillUse = variant === "control" ? "optional" : (s.criteria.skill_use ?? "required");
  const provider = (config: OpencodeOptions) => ({ id: `file://${paths.providerPath}`, config });

  return {
    description: `${s.skill}/${s.scenario}`,
    prompts: ["{{task}}"],
    providers: trials.map((t, i) => ({
      ...provider({
        role: "agent",
        model: opts.agent,
        config: opts.config,
        dir: path.dirname(t.workdir),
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
          variant === "named"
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
        {
          type: "javascript",
          value: `file://${paths.skillEvidencePath}`,
          metric: "skill-used",
          config: {
            skill: s.skill,
            required: skillUse === "required",
            ...(skillUse === "forbidden" ? { forbidden: true } : {}),
          },
        },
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

export function generateRun(
  scenarioDir: string,
  opts: RunOptions,
  paths: RunPaths,
): {
  name: string;
  configPath: string;
  skill: string;
  scenario: string;
  variant: Variant;
  skill_use: SkillUse;
} {
  const s = loadScenario(scenarioDir);
  const variant = variantFor(scenarioDir, opts);
  const name = runNameFor(scenarioDir, opts.agent, variant);
  // SAFETY: the agent sees its working directory, so the path must not name the skill, the model or a control.
  const runDir = path.join(paths.scratchDir, digest(name));
  fs.rmSync(runDir, { recursive: true, force: true });
  fs.mkdirSync(runDir, { recursive: true });
  [paths.scratchDir, runDir].forEach(openToAgent);

  const trials = Array.from({ length: opts.trials ?? 1 }, (_, i) =>
    materialize(s, path.join(runDir, trialLabel(i)), variant),
  );

  const judgeDir = path.join(runDir, "judge");
  fs.mkdirSync(judgeDir, { mode: 0o700 });

  const checklistPath = path.join(runDir, "checklist.json");
  const config = buildConfig(s, trials, opts, paths, variant, judgeDir, checklistPath);
  const configPath = path.join(runDir, "promptfooconfig.json");
  // SAFETY: both carry the grading criteria; the agent must never read them.
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  fs.writeFileSync(checklistPath, JSON.stringify(s.criteria.checklist), { mode: 0o600 });

  return {
    name,
    configPath,
    skill: s.skill,
    scenario: s.scenario,
    variant,
    skill_use: s.criteria.skill_use ?? "required",
  };
}
