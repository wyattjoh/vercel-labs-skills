import { relative, sep } from 'path';
import {
  resolveSkills,
  installGitSkills,
  installWellKnownSkills,
  buildInstallTargets,
  type ResolveResult,
  type CoreInstallResult,
} from './install-core.ts';
import type { WellKnownSkill } from './providers/wellknown.ts';
import type { AgentType, Skill } from './types.ts';

export type { AgentType, Skill } from './types.ts';

export type SkillKind = 'git' | 'local' | 'well-known';

/**
 * A serializable descriptor for a skill discovered by resolve(). It carries its
 * own origin so install() can re-fetch it later without a live temp directory.
 */
export interface ResolvedSkill {
  kind: SkillKind;
  name: string;
  description: string;
  /** The source string this skill was resolved from. */
  source: string;
  /** git/local: captured git ref, for precise re-fetch. */
  ref?: string;
  /** git/local: repo-relative path to the skill, for precise matching. */
  subpath?: string;
  /** well-known: install-directory key, for precise matching. */
  installName?: string;
  pluginName?: string;
}

export interface ResolveOptions {
  /** Search all subdirectories even when a root SKILL.md exists. */
  fullDepth?: boolean;
}

/** Repo-relative path of a discovered skill, using forward slashes. */
function skillSubpath(base: string, skill: Skill): string | undefined {
  const rel = relative(base, skill.path);
  if (!rel || rel === '.') return undefined;
  return rel.split(sep).join('/');
}

function toDescriptors(source: string, result: ResolveResult): ResolvedSkill[] {
  if (result.kind === 'well-known') {
    return result.skills.map((s) => ({
      kind: 'well-known' as const,
      name: s.name,
      description: s.description,
      source,
      installName: s.installName,
    }));
  }
  return result.skills.map((s) => {
    const descriptor: ResolvedSkill = {
      kind: result.kind,
      name: s.name,
      description: s.description,
      source,
    };
    if (result.parsed.ref) descriptor.ref = result.parsed.ref;
    const subpath = skillSubpath(result.base, s);
    if (subpath) descriptor.subpath = subpath;
    if (s.pluginName) descriptor.pluginName = s.pluginName;
    return descriptor;
  });
}

/**
 * Resolve a source into the skills it contains. Accepts any source the CLI
 * accepts (local paths, GitHub/GitLab shorthand and URLs, SSH, direct git,
 * well-known endpoints, with optional #ref and @skill selectors). Returns
 * serializable descriptors; no temp directory survives the call.
 */
export async function resolve(
  source: string,
  options: ResolveOptions = {}
): Promise<ResolvedSkill[]> {
  const result = await resolveSkills(source, { fullDepth: options.fullDepth });
  try {
    return toDescriptors(source, result);
  } finally {
    await result.cleanup();
  }
}

export type InstallMode = 'symlink' | 'copy';

export interface InstallOptions {
  skills: ResolvedSkill[];
  agents: AgentType[];
  global?: boolean;
  cwd?: string;
  mode?: InstallMode;
}

export interface InstallResultEntry {
  skill: ResolvedSkill;
  agent: AgentType;
  success: boolean;
  path: string;
  error?: string;
}

export interface InstallReport {
  skills: ResolvedSkill[];
  results: InstallResultEntry[];
}

function dedupeDescriptors(skills: ResolvedSkill[]): ResolvedSkill[] {
  const seen = new Set<string>();
  const out: ResolvedSkill[] = [];
  for (const s of skills) {
    const key = `${s.source}::${s.kind}::${s.subpath ?? s.installName ?? s.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

function matchGitSkill(
  descriptor: ResolvedSkill,
  base: string,
  skills: Skill[]
): Skill | undefined {
  if (descriptor.subpath) {
    const bySubpath = skills.find((s) => skillSubpath(base, s) === descriptor.subpath);
    if (bySubpath) return bySubpath;
  }
  return skills.find((s) => s.name === descriptor.name);
}

function matchWellKnownSkill(
  descriptor: ResolvedSkill,
  skills: WellKnownSkill[]
): WellKnownSkill | undefined {
  if (descriptor.installName) {
    const byName = skills.find((s) => s.installName === descriptor.installName);
    if (byName) return byName;
  }
  return skills.find((s) => s.name === descriptor.name);
}

/** Map a descriptor and the core results for its skill to public result entries. */
function toEntries(
  descriptor: ResolvedSkill,
  matchedName: string | undefined,
  coreResults: CoreInstallResult[]
): InstallResultEntry[] {
  if (matchedName === undefined) {
    return [
      {
        skill: descriptor,
        agent: 'universal' as AgentType,
        success: false,
        path: '',
        error: `Skill "${descriptor.name}" was not found in source "${descriptor.source}" at install time.`,
      },
    ];
  }
  return coreResults
    .filter((r) => r.skill === matchedName)
    .map((r) => ({
      skill: descriptor,
      agent: r.agentType,
      success: r.success,
      path: r.path,
      ...(r.error ? { error: r.error } : {}),
    }));
}

/**
 * Install skills that were produced by resolve(). Groups by source, re-fetches
 * each source once, matches each descriptor back to its skill, installs to the
 * given agents, and records lock entries. Pure: no prompts, no process exit, no
 * telemetry. Per-(skill, agent) failures are reported in results.
 */
export async function install(options: InstallOptions): Promise<InstallReport> {
  const {
    agents,
    global: installGlobally = false,
    cwd = process.cwd(),
    mode = 'symlink',
  } = options;
  const skills = dedupeDescriptors(options.skills);
  if (agents.length === 0) {
    throw new Error('install requires at least one agent.');
  }

  // Group descriptors by source string.
  const groups = new Map<string, ResolvedSkill[]>();
  for (const s of skills) {
    const arr = groups.get(s.source) ?? [];
    arr.push(s);
    groups.set(s.source, arr);
  }

  const results: InstallResultEntry[] = [];

  for (const [source, descriptors] of groups) {
    const result: ResolveResult = await resolveSkills(source);
    try {
      if (result.kind === 'well-known') {
        const selected: WellKnownSkill[] = [];
        const descByName = new Map<string, ResolvedSkill>();
        for (const d of descriptors) {
          const match = matchWellKnownSkill(d, result.skills);
          if (!match) {
            results.push(...toEntries(d, undefined, []));
            continue;
          }
          selected.push(match);
          descByName.set(match.installName, d);
        }
        if (selected.length > 0) {
          const { results: coreResults } = await installWellKnownSkills({
            skills: selected,
            agents,
            sourceIdentifier: result.parsed.url,
            global: installGlobally,
            cwd,
            mode,
          });
          for (const [installName, d] of descByName) {
            results.push(...toEntries(d, installName, coreResults));
          }
        }
      } else {
        const selected: Skill[] = [];
        const descByDisplay = new Map<string, ResolvedSkill>();
        for (const d of descriptors) {
          const match = matchGitSkill(d, result.base, result.skills);
          if (!match) {
            results.push(...toEntries(d, undefined, []));
            continue;
          }
          selected.push(match);
          descByDisplay.set(match.name, d);
        }
        if (selected.length > 0) {
          const { results: coreResults } = await installGitSkills({
            parsed: result.parsed,
            skills: selected,
            base: result.base,
            targets: buildInstallTargets(agents, [undefined]),
            global: installGlobally,
            cwd,
            mode,
          });
          for (const [display, d] of descByDisplay) {
            results.push(...toEntries(d, display, coreResults));
          }
        }
      }
    } finally {
      await result.cleanup();
    }
  }

  return { skills, results };
}
