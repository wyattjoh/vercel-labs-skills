import { relative, sep } from 'path';
import {
  resolveSkills,
  installGitSkills,
  installWellKnownSkills,
  buildInstallTargets,
  type ResolveResult,
  type CoreInstallResult,
  type SkillKind,
} from './install-core.ts';
import { wellKnownProvider, type WellKnownSkill } from './providers/wellknown.ts';
import { getSkillDisplayName } from './skills.ts';
import { getGitHubToken } from './skill-lock.ts';
import type { BlobSkill } from './blob.ts';
import type { AgentType, Skill } from './types.ts';

export type { AgentType } from './types.ts';
export type { SkillKind } from './install-core.ts';

/**
 * A serializable descriptor for a single skill discovered by {@link resolve}.
 *
 * It carries its own origin so {@link install} can re-fetch it later without a
 * live temp directory, which means a descriptor (or an array of them) can be
 * JSON-serialized, stored, or sent across a process boundary between the
 * resolve and install steps.
 *
 * Fields fall into two groups:
 * - Display metadata (`kind`, `name`, `description`, `source`, `ref`,
 *   `pluginName`): safe for integrators to read and surface in their own UI so
 *   a user can decide what to install.
 * - Matching internals (`subpath`, `fullDepth`, `installName`): used by
 *   {@link install} to match a descriptor back to its skill after re-resolving
 *   the source. Treat these as opaque; do not synthesize or mutate them.
 */
export interface ResolvedSkill {
  /** How the source was resolved: a git repo, a local path, or a well-known endpoint. */
  kind: SkillKind;
  /** Display name of the skill, from its SKILL.md frontmatter. */
  name: string;
  /** One-line description of the skill, from its SKILL.md frontmatter. */
  description: string;
  /** The source string this skill was resolved from. */
  source: string;
  /**
   * git/local: the ref (branch, tag, or commit) baked into `source` at resolve
   * time. Informational display metadata only. {@link install} re-fetches by
   * following `source` (which carries this ref), so a moving branch is
   * re-resolved to its current tip rather than pinned to the commit seen during
   * resolve(); this field is not used for matching.
   */
  ref?: string;
  /**
   * Matching internal. git/local: repo-relative path to the skill. Set for both
   * clone- and blob-resolved skills so the resolve→install round trip can match
   * by path regardless of which path produced the descriptor.
   */
  subpath?: string;
  /**
   * Matching internal. git: whether the source was resolved with full-depth
   * discovery. {@link install} re-resolves at the same depth so the descriptor
   * matches back; when unset it can take the blob fast-path (no clone) instead
   * of forcing a full clone.
   */
  fullDepth?: boolean;
  /** Matching internal. well-known: install-directory key, for precise matching. */
  installName?: string;
  /**
   * Name of the plugin this skill belongs to, if any. Informational display
   * metadata for integrators; not used for matching.
   */
  pluginName?: string;
}

/** Options for {@link resolve}. */
export interface ResolveOptions {
  /**
   * Search all subdirectories for skills even when a root SKILL.md exists.
   * Defaults to false, which lets eligible GitHub sources take the no-clone
   * blob fast-path. Set to true to discover every nested skill in a repo.
   */
  fullDepth?: boolean;
}

/** Repo-relative path of a clone-resolved skill, using forward slashes. */
function skillSubpath(base: string, skill: Skill): string | undefined {
  const rel = relative(base, skill.path);
  if (!rel || rel === '.') return undefined;
  return rel.split(sep).join('/');
}

/** Repo-relative directory of a blob-resolved skill's SKILL.md, if it has one. */
function blobSubpath(skill: Skill): string | undefined {
  if (!('repoPath' in skill)) return undefined;
  const dir = (skill as BlobSkill).repoPath.split('/').slice(0, -1).join('/');
  return dir || undefined;
}

/**
 * Repo-relative directory of a skill regardless of how it was resolved: a clone
 * checkout (base + on-disk path) or an in-memory blob snapshot (repoPath).
 */
function candidateSubpath(base: string | undefined, skill: Skill): string | undefined {
  return base ? skillSubpath(base, skill) : blobSubpath(skill);
}

function toDescriptors(source: string, result: ResolveResult, fullDepth: boolean): ResolvedSkill[] {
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
    const subpath = candidateSubpath(result.base, s);
    if (subpath) descriptor.subpath = subpath;
    if (fullDepth) descriptor.fullDepth = true;
    if (s.pluginName) descriptor.pluginName = s.pluginName;
    return descriptor;
  });
}

/**
 * Resolve a source into the skills it contains.
 *
 * Accepts any source the CLI accepts: local paths, GitHub/GitLab shorthand and
 * URLs, SSH, direct git, and well-known endpoints, with optional `#ref` and
 * `@skill` selectors (e.g. `owner/repo#main@my-skill`). Performs network and
 * filesystem I/O (it may clone a repo or hit a remote API) but cleans up any
 * temp directory before returning, so no live checkout survives the call.
 *
 * @param source - The source string to resolve.
 * @param options - Resolution options. See {@link ResolveOptions}.
 * @returns Serializable {@link ResolvedSkill} descriptors, one per discovered
 *   skill. Pass these (or a chosen subset) to {@link install}.
 * @throws If the source cannot be parsed or resolved (e.g. a missing local
 *   path, an unreachable repo, or an auth failure).
 */
export async function resolve(
  source: string,
  options: ResolveOptions = {}
): Promise<ResolvedSkill[]> {
  // Opt into the GitHub blob fast-path so eligible sources resolve without a
  // clone. The descriptors it yields match identically downstream (install()
  // matches by subpath/name, both of which blob results carry).
  const fullDepth = options.fullDepth ?? false;
  const result = await resolveSkills(source, {
    fullDepth,
    tryBlob: true,
    getToken: getGitHubToken,
  });
  try {
    return toDescriptors(source, result, fullDepth);
  } finally {
    await result.cleanup();
  }
}

/**
 * How a skill's files are placed into an agent's skills directory.
 * - `symlink`: link to a shared canonical copy (the default).
 * - `copy`: write standalone copies of the files.
 */
export type InstallMode = 'symlink' | 'copy';

/** Options for {@link install}. */
export interface InstallOptions {
  /**
   * Descriptors to install, as returned by {@link resolve} (or any subset the
   * caller chose to keep). Duplicates are removed before installing.
   */
  skills: ResolvedSkill[];
  /** Agents to install each skill into. Must contain at least one agent. */
  agents: AgentType[];
  /**
   * Install into each agent's global skills directory instead of the project.
   * Defaults to false (project-local install under `cwd`).
   */
  global?: boolean;
  /** Working directory for project-local installs. Defaults to `process.cwd()`. */
  cwd?: string;
  /** File placement strategy. See {@link InstallMode}. Defaults to `symlink`. */
  mode?: InstallMode;
}

/** The outcome of installing one skill into one agent. */
export interface InstallResultEntry {
  /** The descriptor that was installed. */
  skill: ResolvedSkill;
  /** The agent it was installed into. */
  agent: AgentType;
  /** Whether this (skill, agent) pair installed successfully. */
  success: boolean;
  /** Filesystem path the skill was written to, or `''` on failure. */
  path: string;
  /** Human-readable reason this pair failed, present only when `success` is false. */
  error?: string;
}

/** The full result of an {@link install} call. */
export interface InstallReport {
  /** The deduplicated descriptors that were attempted (the effective input). */
  skills: ResolvedSkill[];
  /**
   * One entry per (skill, agent) pair attempted. A failure for one pair (or one
   * unresolvable source) is reported here rather than thrown, so the array
   * always covers every attempted pair.
   */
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
  base: string | undefined,
  skills: Skill[]
): Skill | undefined {
  // Prefer a precise subpath match (works for both clone and blob results);
  // fall back to display name only when the descriptor carries no subpath
  // (e.g. a root-level skill).
  if (descriptor.subpath) {
    const bySubpath = skills.find((s) => candidateSubpath(base, s) === descriptor.subpath);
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

/**
 * Map a descriptor and the core results for its skill to public result entries.
 * When the skill could not be matched (matchedName is undefined), fans out one
 * failed entry per requested agent so the report always has one entry per
 * (skill, agent) pair attempted (matching the InstallReport contract).
 */
function toEntries(
  descriptor: ResolvedSkill,
  matchedName: string | undefined,
  coreResults: CoreInstallResult[],
  agents: AgentType[]
): InstallResultEntry[] {
  if (matchedName === undefined) {
    return agents.map((agent) => ({
      skill: descriptor,
      agent,
      success: false,
      path: '',
      error: `Skill "${descriptor.name}" was not found in source "${descriptor.source}" at install time.`,
    }));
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
 * given agents, and records lock entries.
 *
 * No interactive prompts, no process.exit, no analytics/telemetry. It does
 * perform network and filesystem I/O: it clones/fetches each source and writes
 * skill files plus lock entries. A per-(skill, agent) failure is reported in
 * results; a source that cannot be resolved at all (network, auth, deleted
 * repo) fails every one of its descriptors in results rather than throwing.
 *
 * Note: this function performs no console output of its own. The one exception
 * is that global installs against a GitHub source may emit a single rate-limit
 * warning to stderr via the shared GitHub token helper in skill-lock.ts.
 *
 * @param options - What to install and where. See {@link InstallOptions}.
 * @returns A report with the deduplicated input and one result entry per
 *   (skill, agent) pair attempted. See {@link InstallReport}.
 * @throws If `options.agents` is empty. Per-skill and per-source resolution
 *   failures are reported in the result entries, not thrown.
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
    // Re-resolve at the same discovery depth the descriptors were produced with
    // so they match back. If any descriptor in the group used full-depth, widen
    // the whole group to full-depth (safe: matching is narrow, by subpath/name,
    // not by position or list order). Otherwise opt into the blob fast-path so
    // eligible GitHub sources install without a clone — blob-resolved skills
    // carry their files in memory and match by the subpath recorded at resolve.
    const groupFullDepth = descriptors.some((d) => d.fullDepth);
    let result: ResolveResult;
    try {
      result = await resolveSkills(source, {
        fullDepth: groupFullDepth,
        tryBlob: true,
        getToken: getGitHubToken,
      });
    } catch (err) {
      // A source that cannot be resolved fails every descriptor for that source
      // rather than aborting the whole install. Keeps the per-entry error model
      // consistent and lets other sources still install.
      const message = err instanceof Error ? err.message : String(err);
      for (const d of descriptors) {
        for (const agent of agents) {
          results.push({
            skill: d,
            agent,
            success: false,
            path: '',
            error: `Failed to resolve source "${source}": ${message}`,
          });
        }
      }
      continue;
    }
    try {
      if (result.kind === 'well-known') {
        // Install each matched skill once (deduped by installName), but keep one
        // matched record per descriptor so every descriptor — even two that
        // resolve to the same skill — gets its own report entries.
        const selectedByKey = new Map<string, WellKnownSkill>();
        const matched: Array<{ descriptor: ResolvedSkill; key: string }> = [];
        for (const d of descriptors) {
          const match = matchWellKnownSkill(d, result.skills);
          if (!match) {
            results.push(...toEntries(d, undefined, [], agents));
            continue;
          }
          selectedByKey.set(match.installName, match);
          matched.push({ descriptor: d, key: match.installName });
        }
        if (selectedByKey.size > 0) {
          const { results: coreResults } = await installWellKnownSkills({
            skills: [...selectedByKey.values()],
            agents,
            // Mirror the CLI: derive the lock sourceIdentifier via
            // wellKnownProvider.getSourceIdentifier (returns the bare hostname)
            // so API-written and CLI-written lock entries are identical.
            sourceIdentifier: wellKnownProvider.getSourceIdentifier(result.parsed.url),
            global: installGlobally,
            cwd,
            mode,
          });
          for (const { descriptor, key } of matched) {
            results.push(...toEntries(descriptor, key, coreResults, agents));
          }
        }
      } else {
        // Install each matched skill once (deduped by display name), but keep one
        // matched record per descriptor. The key is the core's display name
        // (getSkillDisplayName) so toEntries() filters coreResults correctly even
        // when a skill's frontmatter name is empty.
        const selectedByKey = new Map<string, Skill>();
        const matched: Array<{ descriptor: ResolvedSkill; key: string }> = [];
        for (const d of descriptors) {
          const match = matchGitSkill(d, result.base, result.skills);
          if (!match) {
            results.push(...toEntries(d, undefined, [], agents));
            continue;
          }
          const key = getSkillDisplayName(match);
          selectedByKey.set(key, match);
          matched.push({ descriptor: d, key });
        }
        if (selectedByKey.size > 0) {
          const { results: coreResults } = await installGitSkills({
            parsed: result.parsed,
            skills: [...selectedByKey.values()],
            base: result.base,
            targets: buildInstallTargets(agents, [undefined]),
            global: installGlobally,
            cwd,
            mode,
            blobResult: result.blobResult ?? null,
          });
          for (const { descriptor, key } of matched) {
            results.push(...toEntries(descriptor, key, coreResults, agents));
          }
        }
      }
    } finally {
      await result.cleanup();
    }
  }

  return { skills, results };
}
