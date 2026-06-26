import { existsSync } from 'fs';
import type { AgentType, ParsedSource, Skill } from './types.ts';
import { agents } from './agents.ts';
import { parseSource } from './source-parser.ts';
import { cloneRepo, cleanupTempDir } from './git.ts';
import { discoverSkills, filterSkills } from './skills.ts';
import { wellKnownProvider, type WellKnownSkill } from './providers/wellknown.ts';

export interface InstallTarget {
  agent: AgentType;
  subagent?: string;
}

/** Human-readable label for an install target, e.g. "Eve (research)". */
export function targetDisplayName(target: InstallTarget): string {
  const base = agents[target.agent].displayName;
  return target.subagent ? `${base} (${target.subagent})` : base;
}

/** Stable key used to deduplicate / index per-target state. */
export function targetKey(target: InstallTarget): string {
  return target.subagent ? `${target.agent}:${target.subagent}` : target.agent;
}

/**
 * Expand the selected agents into concrete install targets, fanning Eve out
 * across the chosen subagents (root and/or named subagents).
 */
export function buildInstallTargets(
  targetAgents: AgentType[],
  eveSubagentTargets: Array<string | undefined>
): InstallTarget[] {
  const targets: InstallTarget[] = [];
  for (const agent of targetAgents) {
    if (agent === 'eve') {
      for (const subagent of eveSubagentTargets) {
        targets.push({ agent, subagent });
      }
    } else {
      targets.push({ agent });
    }
  }
  return targets;
}

export type SkillKind = 'git' | 'local' | 'well-known';

export type ResolveResult =
  | {
      kind: 'git' | 'local';
      parsed: ParsedSource;
      base: string;
      skills: Skill[];
      cleanup: () => Promise<void>;
    }
  | {
      kind: 'well-known';
      parsed: ParsedSource;
      skills: WellKnownSkill[];
      cleanup: () => Promise<void>;
    };

export interface ResolveSkillsOptions {
  fullDepth?: boolean;
}

const noopCleanup = async (): Promise<void> => {};

/**
 * Resolve a source string into the skills it contains. Shared by the public
 * `resolve`/`install` API and the CLI. Clones git sources to a temp dir (the
 * caller must call cleanup()), reads local paths in place, and fetches
 * well-known endpoints. Honors a `@skill` filter baked into the source.
 */
export async function resolveSkills(
  source: string,
  options: ResolveSkillsOptions = {}
): Promise<ResolveResult> {
  const parsed = parseSource(source);
  // A `@skill` selector in the source narrows discovery, matching CLI semantics.
  const includeInternal = !!parsed.skillFilter;

  if (parsed.type === 'well-known') {
    const skills = await wellKnownProvider.fetchAllSkills(parsed.url);
    const filtered = parsed.skillFilter
      ? skills.filter((s) => s.installName === parsed.skillFilter || s.name === parsed.skillFilter)
      : skills;
    return { kind: 'well-known', parsed, skills: filtered, cleanup: noopCleanup };
  }

  if (parsed.type === 'local') {
    if (!existsSync(parsed.localPath!)) {
      throw new Error(`Local path does not exist: ${parsed.localPath}`);
    }
    const skills = await discoverSkills(parsed.localPath!, parsed.subpath, {
      includeInternal,
      fullDepth: options.fullDepth,
    });
    const filtered = parsed.skillFilter ? filterSkills(skills, [parsed.skillFilter]) : skills;
    return {
      kind: 'local',
      parsed,
      base: parsed.localPath!,
      skills: filtered,
      cleanup: noopCleanup,
    };
  }

  // git / github / gitlab: clone to a temp dir.
  const tempDir = await cloneRepo(parsed.url, parsed.ref);
  try {
    const skills = await discoverSkills(tempDir, parsed.subpath, {
      includeInternal,
      fullDepth: options.fullDepth,
    });
    const filtered = parsed.skillFilter ? filterSkills(skills, [parsed.skillFilter]) : skills;
    return {
      kind: 'git',
      parsed,
      base: tempDir,
      skills: filtered,
      cleanup: () => cleanupTempDir(tempDir),
    };
  } catch (err) {
    await cleanupTempDir(tempDir);
    throw err;
  }
}
