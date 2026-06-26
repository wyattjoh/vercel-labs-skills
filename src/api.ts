import { relative, sep } from 'path';
import { resolveSkills, type ResolveResult } from './install-core.ts';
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
