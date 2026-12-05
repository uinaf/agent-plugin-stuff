import fs from "node:fs";
import path from "node:path";
import { lintSkills } from "./lint.ts";
import { lintRules } from "./rules.ts";
import type { RuleLintOptions } from "./rules.ts";

const MANIFEST_PATHS = ["plugin.json", ".cursor-plugin/plugin.json", ".claude-plugin/plugin.json"];

const MCP_PATHS = ["mcp.json", ".mcp.json", "mcp_config.json"];

export interface PluginLintReport {
  errors: Array<string>;
  skillsCount: number;
  rulesCount: number;
  manifestsCount: number;
  mcpCount: number;
}

function readJsonObject(
  file: string,
  label: string,
  errors: Array<string>,
): Record<string, unknown> | undefined {
  let parsed: unknown;

  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    errors.push(`${label}: invalid JSON: ${message}`);

    return undefined;
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    errors.push(`${label}: expected a JSON object`);

    return undefined;
  }

  return parsed as Record<string, unknown>;
}

function checkDeclaredPaths(
  manifest: Record<string, unknown>,
  key: string,
  root: string,
  label: string,
  errors: Array<string>,
): void {
  const value = manifest[key];

  if (value === undefined) {
    return;
  }

  const items = typeof value === "string" ? [value] : Array.isArray(value) ? value : undefined;

  if (items === undefined) {
    errors.push(`${label}: ${key} must be a string or an array of strings`);

    return;
  }

  for (const item of items) {
    if (typeof item !== "string" || item.trim() === "") {
      errors.push(`${label}: ${key} entries must be non-empty strings`);
      continue;
    }

    const full = path.resolve(root, item);

    if (!fs.existsSync(full)) {
      errors.push(`${label}: ${key} target does not exist: ${item}`);
    }
  }
}

function lintManifests(root: string, errors: Array<string>): number {
  const names: Array<{ label: string; name: string }> = [];
  const descriptions: Array<{ label: string; description: string }> = [];
  let count = 0;

  for (const rel of MANIFEST_PATHS) {
    const file = path.join(root, rel);

    if (!fs.existsSync(file)) {
      continue;
    }

    count++;
    const manifest = readJsonObject(file, rel, errors);

    if (manifest === undefined) {
      continue;
    }

    if (typeof manifest.name !== "string" || manifest.name.trim() === "") {
      errors.push(`${rel}: name is required and must be a non-empty string`);
    } else {
      names.push({ label: rel, name: manifest.name.trim() });
    }

    if (typeof manifest.description !== "string" || manifest.description.trim() === "") {
      errors.push(`${rel}: description is required and must be a non-empty string`);
    } else {
      descriptions.push({ label: rel, description: manifest.description.trim() });
    }

    for (const key of ["skills", "agents", "commands"]) {
      checkDeclaredPaths(manifest, key, root, rel, errors);
    }
  }

  if (names.length > 1) {
    const primary = names[0];

    for (const other of names.slice(1)) {
      if (other.name !== primary.name) {
        errors.push(
          `${other.label}: name ${JSON.stringify(other.name)} differs from ${primary.label} (${JSON.stringify(primary.name)})`,
        );
      }
    }
  }

  if (descriptions.length > 1) {
    const primary = descriptions[0];

    for (const other of descriptions.slice(1)) {
      if (other.description !== primary.description) {
        errors.push(`${other.label}: description differs from ${primary.label}`);
      }
    }
  }

  return count;
}

function normalizeMcpServer(raw: unknown): Record<string, unknown> | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }

  const server = raw as Record<string, unknown>;
  const normalized: Record<string, unknown> = {};

  for (const key of ["type", "url", "command", "args"]) {
    if (server[key] !== undefined) {
      normalized[key] = server[key];
    }
  }

  return normalized;
}

function lintMcpConfigs(root: string, errors: Array<string>): number {
  const parsedConfigs: Array<{ label: string; servers: Record<string, Record<string, unknown>> }> =
    [];

  let count = 0;

  for (const rel of MCP_PATHS) {
    const file = path.join(root, rel);

    if (!fs.existsSync(file)) {
      continue;
    }

    count++;
    const config = readJsonObject(file, rel, errors);

    if (config === undefined) {
      continue;
    }

    const rawServers = config.mcpServers;

    if (rawServers === null || typeof rawServers !== "object" || Array.isArray(rawServers)) {
      errors.push(`${rel}: mcpServers must be an object`);
      continue;
    }

    const servers: Record<string, Record<string, unknown>> = {};

    for (const [name, entry] of Object.entries(rawServers as Record<string, unknown>).sort(
      ([a], [b]) => a.localeCompare(b),
    )) {
      const normalized = normalizeMcpServer(entry);

      if (normalized === undefined) {
        errors.push(`${rel}: mcpServers.${name} must be an object`);
        continue;
      }

      if (normalized.url === undefined && normalized.command === undefined) {
        errors.push(`${rel}: mcpServers.${name} must set url or command`);
      }

      servers[name] = normalized;
    }

    parsedConfigs.push({ label: rel, servers });
  }

  if (parsedConfigs.length > 1) {
    const primary = parsedConfigs[0];

    for (const other of parsedConfigs.slice(1)) {
      const aKeys = Object.keys(primary.servers);
      const bKeys = Object.keys(other.servers);

      if (JSON.stringify(aKeys) !== JSON.stringify(bKeys)) {
        errors.push(
          `${other.label}: mcpServers keys (${bKeys.join(", ")}) differ from ${primary.label} (${aKeys.join(", ")})`,
        );
        continue;
      }

      for (const name of aKeys) {
        const a = primary.servers[name];
        const b = other.servers[name];

        if (
          a.url !== b.url ||
          a.command !== b.command ||
          JSON.stringify(a.args) !== JSON.stringify(b.args)
        ) {
          errors.push(`${other.label}: mcpServers.${name} differs from ${primary.label}`);
        }
      }
    }
  }

  return count;
}

export function lintPlugin(root: string, options: RuleLintOptions = {}): PluginLintReport {
  const errors: Array<string> = [];
  const manifestsCount = lintManifests(root, errors);
  const mcpCount = lintMcpConfigs(root, errors);
  const skills = lintSkills(root);
  const rules = lintRules(root, options);

  errors.push(...skills.errors, ...rules.errors);

  return {
    errors: [...new Set(errors)],
    skillsCount: skills.count,
    rulesCount: rules.count,
    manifestsCount,
    mcpCount,
  };
}
