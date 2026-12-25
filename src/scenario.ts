import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { OpencodeOptions } from "./opencode-provider.ts";
import { SKIPPED_DIRS } from "./transform.ts";

export const FILE_BLOCK = /^=+ FILE: (.+?) =+\n([\s\S]*?)\n=+ END FILE =+$/gm;

export interface ChecklistItem {
  name: string;
  description: string;
  max_score: number;
}

export interface Criteria {
  type: string;
  context?: string;
  skill_use?: "required" | "optional" | "forbidden";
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
  criteria: Criteria;
}

export interface RunOptions {
  agent: string;
  judge: string;
  config: string;
  control?: boolean;
  trials?: number;
}

export type Variant = "control" | "named" | "auto";

export interface TrialDir {
  workdir: string;
  manifestPath: string;
}

export interface RunPaths {
  scratchDir: string;
  transformPath: string;
  providerPath: string;
  skillEvidencePath: string;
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
  const taskMd = fs.readFileSync(path.join(scenarioDir, "task.md"), "utf8");
  const hidden = isHiddenSkill(fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf8"));
  let parsed: { criteria: Criteria; alternatives: Array<string> };

  try {
    parsed = parseCriteria(scenarioDir, hidden);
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

  return {
    skill,
    scenario,
    skillDir,
    alternatives,
    task,
    files,
    criteria,
  };
}

export function parseCriteria(
  scenarioDir: string,
  hidden: boolean,
): { criteria: Criteria; alternatives: Array<string> } {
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
    for (const key of ["name", "description"] as const) {
      const value: unknown = item?.[key];

      if (typeof value !== "string" || value.trim() === "") {
        throw new Error(`checklist[${i}].${key} must be a non-empty string`);
      }
    }

    if (!Number.isFinite(item.max_score) || item.max_score <= 0) {
      throw new Error(`checklist[${i}].max_score must be a positive number`);
    }
  }

  if (hidden && (criteria.skill_use === "forbidden" || criteria.install !== undefined)) {
    throw new Error("a hidden skill is always invoked, so it has no routing to test");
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
  const invocable = (name: string): boolean => {
    const dir = path.join(skillsRoot, name);
    const md = path.join(dir, "SKILL.md");

    return (
      name !== self &&
      !name.startsWith(".") &&
      fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true &&
      fs.lstatSync(md, { throwIfNoEntry: false })?.isFile() === true &&
      !isHiddenSkill(fs.readFileSync(md, "utf8"))
    );
  };

  if (install === "all") {
    const all = fs.readdirSync(skillsRoot).filter(invocable).sort();

    if (all.length === 0) {
      throw new Error(`install "all" finds no other model-invocable skill`);
    }

    return all;
  }

  if (!Array.isArray(install) || install.length === 0) {
    throw new Error(`install must be "all" or a non-empty list of skills`);
  }

  for (const name of install) {
    if (typeof name !== "string" || name.includes("/") || !invocable(name)) {
      throw new Error(
        `install names ${JSON.stringify(name)}, not another model-invocable skill under the root`,
      );
    }
  }

  return [...new Set(install)].sort();
}

const digest = (value: string): string =>
  createHash("sha256").update(value).digest("hex").slice(0, 12);

export function variantFor(scenarioDir: string, opts: Pick<RunOptions, "control">): Variant {
  if (opts.control) {
    return "control";
  }

  const skillMd = path.join(locate(scenarioDir).skillDir, "SKILL.md");

  return isHiddenSkill(fs.readFileSync(skillMd, "utf8")) ? "named" : "auto";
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

export function isIsolated(): boolean {
  return (
    process.env.SKILLCHECK_ISOLATED === "1" &&
    (fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv")) &&
    process.getuid?.() === 0
  );
}

export function agentIds(): { uid: number; gid: number } {
  const uid = Number(process.env.SKILLCHECK_AGENT_UID);
  const gid = Number(process.env.SKILLCHECK_AGENT_GID ?? process.env.SKILLCHECK_AGENT_UID);

  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid <= 0 || gid <= 0) {
    throw new Error("isolated run without SKILLCHECK_AGENT_UID: refusing to run the agent as root");
  }

  return { uid, gid };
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

const RESERVED = new Set([
  ".opencode",
  ".claude",
  ".agents",
  "node_modules",
  "opencode.json",
  "opencode.jsonc",
]);

export const MISPLACED_EVALS = "scenarios live in evals/<skill>/<scenario>/, not in the skill";

const SKILL_ROOT = path.join(".opencode", "skills");

export function materialize(
  s: Scenario,
  runDir: string,
  variant: Variant,
): { workdir: string; manifestPath: string } {
  const workdir = path.join(runDir, "workdir");
  fs.rmSync(runDir, { recursive: true, force: true });
  fs.mkdirSync(workdir, { recursive: true });

  const seen = new Set<string>();

  // SAFETY: fixtures stay below workdir and outside the paths OpenCode loads settings and skills from.
  const planned = s.files.map((f) => {
    const dest = path.resolve(workdir, f.name);
    const rel = path.relative(workdir, dest);

    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`embedded file escapes workdir: ${f.name}`);
    }

    if (RESERVED.has(rel.split(path.sep)[0])) {
      throw new Error(`embedded file targets a reserved path: ${f.name}`);
    }

    if (seen.has(dest)) {
      throw new Error(`duplicate embedded file: ${f.name}`);
    }

    seen.add(dest);

    return { dest, content: f.content };
  });

  for (const { dest, content } of planned) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }

  const skillsRoot = path.dirname(s.skillDir);

  const installed =
    variant === "control"
      ? []
      : [
          ...new Set([
            s.skill,
            ...linkedSiblings(s.skillDir),
            ...s.alternatives.flatMap((a) => [a, ...linkedSiblings(path.join(skillsRoot, a))]),
          ]),
        ];

  for (const name of installed) {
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

  if (variant !== "control") {
    const skillMd = path.join(workdir, SKILL_ROOT, s.skill, "SKILL.md");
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
  const manifestPath = path.join(runDir, "manifest.json");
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
          threshold: 0.7,
          assert: s.criteria.checklist.map((item) => ({
            type: "llm-rubric",
            value: `${item.name}: ${item.description}`,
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

export function giveToAgent(target: string): void {
  const { uid, gid } = agentIds();
  fs.lchownSync(target, uid, gid);

  if (fs.lstatSync(target).isDirectory()) {
    for (const entry of fs.readdirSync(target)) {
      giveToAgent(path.join(target, entry));
    }
  }
}

function handOverToAgent(runDir: string, trials: Array<TrialDir>): void {
  for (const dir of [path.dirname(runDir), runDir]) {
    fs.chmodSync(dir, 0o711);
  }

  for (const t of trials) {
    fs.chmodSync(path.dirname(t.workdir), 0o711);
    giveToAgent(t.workdir);
  }
}

export function generateRun(
  scenarioDir: string,
  opts: RunOptions,
  paths: RunPaths,
): { name: string; configPath: string; skill: string; scenario: string; variant: Variant } {
  const s = loadScenario(scenarioDir);
  const variant = variantFor(scenarioDir, opts);
  const name = runNameFor(scenarioDir, opts.agent, variant);
  // SAFETY: the agent sees its working directory, so the path must not name the skill, the model or a control.
  const runDir = path.join(paths.scratchDir, digest(name));
  fs.rmSync(runDir, { recursive: true, force: true });

  const trials = Array.from({ length: opts.trials ?? 1 }, (_, i) =>
    materialize(s, path.join(runDir, trialLabel(i)), variant),
  );

  const judgeDir = path.join(runDir, "judge");
  fs.mkdirSync(judgeDir, { mode: 0o700 });

  const config = buildConfig(s, trials, opts, paths, variant, judgeDir);
  const configPath = path.join(runDir, "promptfooconfig.json");
  // SAFETY: the config carries the grading criteria; the agent must never read it.
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });

  if (isIsolated()) {
    handOverToAgent(runDir, trials);
  }

  return { name, configPath, skill: s.skill, scenario: s.scenario, variant };
}
