import {
  resolveSkills,
  installGitSkills,
  installWellKnownSkills,
  buildInstallTargets,
  type ResolveResult,
  type CoreInstallResult,
  type SkillKind,
} from './install-core.ts';
import { wellKnownProvider } from './providers/wellknown.ts';
import { getGitHubToken } from './skill-lock.ts';
import type { AgentType, Skill } from './types.ts';

export type { AgentType } from './types.ts';
export type { SkillKind } from './install-core.ts';

/**
 * Read-only display metadata for one skill discovered by {@link resolve}.
 *
 * These fields are safe for integrators to read and surface in their own UI so a
 * user can decide what to install. To install a subset, pass the exact objects
 * from {@link ResolveHandle.skills} back to {@link ResolveHandle.install} (or the
 * standalone {@link install}); selection is by object identity, so do not clone
 * or synthesize descriptors.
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
  /** Name of the plugin this skill belongs to, if any. */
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
  /**
   * Include skills marked `metadata.internal` in the result. Defaults to false
   * (or true when the source carries an `@skill` selector that names one). Set
   * to true to surface internal skills for selection, e.g. in a skill browser.
   */
  includeInternal?: boolean;
}

/**
 * How a skill's files are placed into an agent's skills directory.
 * - `symlink`: link to a shared canonical copy (the default).
 * - `copy`: write standalone copies of the files.
 *
 * Declared here (rather than re-exported) to keep internal modules out of the
 * published types. Must stay structurally identical to `InstallMode` in
 * `installer.ts`, which is the source of truth; the values are passed straight
 * through to it.
 */
export type InstallMode = 'symlink' | 'copy';

/** Options for {@link ResolveHandle.install} / {@link install}. */
export interface InstallOptions {
  /** Agents to install each skill into. Must contain at least one agent. */
  agents: AgentType[];
  /**
   * Which resolved skills to install. Pass a subset of the handle's
   * {@link ResolveHandle.skills} (by object identity) to install only those.
   * Defaults to all of the handle's skills.
   */
  skills?: readonly ResolvedSkill[];
  /**
   * Install into each agent's global skills directory instead of the project.
   * Defaults to false (project-local install under `cwd`).
   */
  global?: boolean;
  /** Working directory for project-local installs. Defaults to `process.cwd()`. */
  cwd?: string;
  /** File placement strategy. See {@link InstallMode}. Defaults to `symlink`. */
  mode?: InstallMode;
  /**
   * Eve subagents to install into, applied only when `agents` includes `'eve'`.
   * Each entry is a subagent name targeting `agent/subagents/<name>/skills`; the
   * literal `'root'` targets Eve's root `agent/skills`. Defaults to `['root']`
   * (root only). Ignored for non-Eve agents and for well-known sources, which
   * have no subagent layout.
   */
  eveSubagents?: string[];
}

/** The outcome of installing one skill into one agent (or Eve subagent). */
export interface InstallResultEntry {
  /** The descriptor that was installed. */
  skill: ResolvedSkill;
  /** The agent it was installed into. */
  agent: AgentType;
  /**
   * The Eve subagent this entry targeted, when `agent` is `'eve'` and a named
   * subagent (not root) was requested. Distinguishes entries that share an agent
   * but differ by subagent. Omitted for root installs and non-Eve agents.
   */
  subagent?: string;
  /** Whether this (skill, agent, subagent) target installed successfully. */
  success: boolean;
  /** Filesystem path the skill was written to, or `''` on failure. */
  path: string;
  /** Human-readable reason this target failed, present only when `success` is false. */
  error?: string;
}

/** The full result of an {@link install} call. */
export interface InstallReport {
  /** The descriptors that were installed (the selected subset, or all). */
  skills: ResolvedSkill[];
  /** One entry per (skill, agent, Eve subagent) target attempted. */
  results: InstallResultEntry[];
}

/**
 * A live resolution produced by {@link resolve}. It holds the checkout (or
 * in-memory blob snapshot) the skills were resolved from, so {@link install}
 * writes those exact bytes without re-fetching the source.
 *
 * Lifecycle: {@link install} releases the underlying checkout when it finishes.
 * A handle backed by a freshly cloned repo is therefore single-use, and a second
 * {@link install} on it throws. Handles whose bytes stay available (local paths,
 * blob snapshots, well-known sources) can be installed more than once. Call
 * {@link cleanup} directly for the resolve-but-don't-install case; both
 * {@link cleanup} and a reusable {@link install} are safe to call repeatedly.
 */
export interface ResolveHandle {
  /** Read-only display metadata for the resolved skills, for preview/selection. */
  readonly skills: readonly ResolvedSkill[];
  /** Install some or all of the resolved skills. See {@link InstallOptions}. */
  install(options: InstallOptions): Promise<InstallReport>;
  /** Release the underlying checkout. Idempotent. */
  cleanup(): Promise<void>;
}

/** A resolved skill paired with the live git/local skill it was derived from. */
interface ResolvedPair {
  descriptor: ResolvedSkill;
  skill: Skill;
}

type WellKnownProviderSkill = Extract<ResolveResult, { kind: 'well-known' }>['skills'][number];

/** A resolved skill paired with the live well-known skill it was derived from. */
interface ResolvedWellKnownPair {
  descriptor: ResolvedSkill;
  skill: WellKnownProviderSkill;
}

/**
 * Resolve a source into the skills it contains, keeping the checkout alive so
 * the returned {@link ResolveHandle} can install them without re-fetching.
 *
 * Accepts any source the CLI accepts: local paths, GitHub/GitLab shorthand and
 * URLs, SSH, direct git, and well-known endpoints, with optional `#ref` and
 * `@skill` selectors (e.g. `owner/repo#main@my-skill`). Performs network and
 * filesystem I/O (it may clone a repo or hit a remote API).
 *
 * @param source - The source string to resolve.
 * @param options - Resolution options. See {@link ResolveOptions}.
 * @returns A handle whose `skills` describe what was found. Install via
 *   `handle.install(...)` (or {@link install}); release without installing via
 *   `handle.cleanup()`.
 * @throws If the source cannot be parsed or resolved (e.g. a missing local
 *   path, an unreachable repo, or an auth failure). No checkout leaks on throw.
 */
export async function resolve(
  source: string,
  options: ResolveOptions = {}
): Promise<ResolveHandle> {
  // Opt into the GitHub blob fast-path so eligible sources resolve without a
  // clone; install() handles a blob snapshot and a clone identically.
  const result = await resolveSkills(source, {
    fullDepth: options.fullDepth ?? false,
    ...(options.includeInternal !== undefined && { includeInternal: options.includeInternal }),
    tryBlob: true,
    getToken: getGitHubToken,
  });
  return createHandle(source, result);
}

/**
 * Install some or all of a handle's resolved skills. Equivalent to
 * `handle.install(options)`; provided as a standalone function for the
 * `resolve` + `install` call style.
 *
 * Performs no console output and never throws on a per-target failure: each
 * (skill, agent, Eve subagent) target reports its own success/error in the
 * returned {@link InstallReport}. Releases the handle's checkout when done.
 *
 * @throws If `options.agents` is empty.
 */
export function install(handle: ResolveHandle, options: InstallOptions): Promise<InstallReport> {
  return handle.install(options);
}

function createHandle(source: string, result: ResolveResult): ResolveHandle {
  const descriptorSource =
    result.kind === 'local' && result.parsed.localPath ? result.parsed.localPath : source;

  let disposed = false;
  async function cleanup(): Promise<void> {
    if (disposed) return;
    disposed = true;
    await result.cleanup();
  }

  // Only a freshly cloned repo has a checkout that install() deletes; local,
  // blob-snapshot, and well-known sources keep their bytes, so they stay
  // reusable. Guard reuse of clone-backed handles with a clear error instead of
  // letting install() fail obscurely against a deleted temp dir.
  const releasesCheckout = result.kind === 'git' && !!result.base && !result.blobResult;
  let consumed = false;
  function guardedInstall(run: () => Promise<InstallReport>): Promise<InstallReport> {
    if (consumed) {
      return Promise.reject(
        new Error('This resolve handle has already been consumed; call resolve() again to install.')
      );
    }
    if (releasesCheckout) consumed = true;
    return withCleanup(cleanup, run);
  }

  if (result.kind === 'well-known') {
    const pairs: ResolvedWellKnownPair[] = result.skills.map((skill) => ({
      descriptor: describeSkill('well-known', skill.name, skill.description, descriptorSource),
      skill,
    }));
    return {
      skills: pairs.map((p) => p.descriptor),
      cleanup,
      install: (options) => guardedInstall(() => installWellKnown(result, pairs, options)),
    };
  }

  const pairs: ResolvedPair[] = result.skills.map((skill) => ({
    descriptor: describeSkill(
      result.kind,
      skill.name,
      skill.description,
      descriptorSource,
      skill.pluginName
    ),
    skill,
  }));
  return {
    skills: pairs.map((p) => p.descriptor),
    cleanup,
    install: (options) => guardedInstall(() => installGit(result, pairs, options)),
  };
}

function describeSkill(
  kind: SkillKind,
  name: string,
  description: string,
  source: string,
  pluginName?: string
): ResolvedSkill {
  const descriptor: ResolvedSkill = { kind, name, description, source };
  if (pluginName) descriptor.pluginName = pluginName;
  return descriptor;
}

async function withCleanup(
  cleanup: () => Promise<void>,
  run: () => Promise<InstallReport>
): Promise<InstallReport> {
  try {
    return await run();
  } finally {
    await cleanup();
  }
}

/**
 * Narrow a handle's pairs to the requested subset (by object identity), or all
 * pairs when no selection was passed.
 */
function selectPairs<P extends { descriptor: ResolvedSkill }>(
  pairs: P[],
  requested?: readonly ResolvedSkill[]
): P[] {
  if (!requested) return pairs;
  const wanted = new Set(requested);
  return pairs.filter((p) => wanted.has(p.descriptor));
}

function toEntry(result: CoreInstallResult, descriptor: ResolvedSkill): InstallResultEntry {
  return {
    skill: descriptor,
    agent: result.agentType,
    ...(result.subagent ? { subagent: result.subagent } : {}),
    success: result.success,
    path: result.path,
    ...(result.error ? { error: result.error } : {}),
  };
}

async function installGit(
  result: Extract<ResolveResult, { kind: 'git' | 'local' }>,
  pairs: ResolvedPair[],
  options: InstallOptions
): Promise<InstallReport> {
  const { agents, global = false, cwd = process.cwd(), mode = 'symlink', eveSubagents } = options;
  if (agents.length === 0) {
    throw new Error('install requires at least one agent.');
  }

  const selected = selectPairs(pairs, options.skills);

  // 'root' (or an empty list) maps to Eve's root skills dir; named entries fan
  // out per subagent. buildInstallTargets only applies these when 'eve' is among
  // the agents.
  const eveSubagentTargets: Array<string | undefined> =
    eveSubagents && eveSubagents.length > 0
      ? eveSubagents.map((s) => (s === 'root' ? undefined : s))
      : [undefined];
  const targets = buildInstallTargets(agents, eveSubagentTargets);

  const { results: coreResults } = await installGitSkills({
    parsed: result.parsed,
    skills: selected.map((p) => p.skill),
    base: result.base,
    targets,
    eveSubagentTargets,
    global,
    cwd,
    mode,
    blobResult: result.blobResult ?? null,
  });

  // Correlate each result to its descriptor by skillIndex (the position in the
  // `skills` array we passed) rather than by display name.
  const results = coreResults.map((r) => toEntry(r, selected[r.skillIndex]!.descriptor));
  return { skills: selected.map((p) => p.descriptor), results };
}

async function installWellKnown(
  result: Extract<ResolveResult, { kind: 'well-known' }>,
  pairs: ResolvedWellKnownPair[],
  options: InstallOptions
): Promise<InstallReport> {
  const { agents, global = false, cwd = process.cwd(), mode = 'symlink' } = options;
  if (agents.length === 0) {
    throw new Error('install requires at least one agent.');
  }

  const selected = selectPairs(pairs, options.skills);

  const { results: coreResults } = await installWellKnownSkills({
    skills: selected.map((p) => p.skill),
    agents,
    // Mirror the CLI: derive the lock sourceIdentifier via
    // wellKnownProvider.getSourceIdentifier (the bare hostname) so API-written
    // and CLI-written lock entries are identical.
    sourceIdentifier: wellKnownProvider.getSourceIdentifier(result.parsed.url),
    global,
    cwd,
    mode,
  });

  const results = coreResults.map((r) => toEntry(r, selected[r.skillIndex]!.descriptor));
  return { skills: selected.map((p) => p.descriptor), results };
}
