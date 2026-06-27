import { existsSync } from 'fs';
import { createHash } from 'node:crypto';
import { join, dirname, sep } from 'path';
import type { AgentType, ParsedSource, Skill } from './types.ts';
import { agents } from './agents.ts';
import { parseSource, getOwnerRepo } from './source-parser.ts';
import { cloneRepo, cleanupTempDir, getHeadSha, isFullCommitSha } from './git.ts';
import { discoverSkills, filterSkills, getSkillDisplayName } from './skills.ts';
import { wellKnownProvider, type WellKnownSkill } from './providers/wellknown.ts';
import {
  installSkillForAgent,
  installBlobSkillForAgent,
  installWellKnownSkillForAgent,
  type InstallMode,
} from './installer.ts';
import { addSkillToLock, getGitHubToken } from './skill-lock.ts';
import { addSkillToLocalLock, computeSkillFolderHash } from './local-lock.ts';
import {
  fetchRepoTree,
  getSkillFolderHashFromTree,
  tryBlobInstall,
  isBlobEligible,
  type BlobInstallResult,
  type BlobSkill,
} from './blob.ts';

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
      /** Directory the skills were discovered in. Undefined for blob results,
       *  which carry no on-disk checkout. */
      base?: string;
      skills: Skill[];
      /** Set when the GitHub blob fast-path resolved the skills. */
      blobResult?: BlobInstallResult | null;
      /**
       * The exact commit SHA the clone checked out, when resolvable. Lets callers
       * pin a later install to this commit instead of re-resolving a moving
       * branch. Undefined for local paths and blob-resolved skills (the blob
       * download API is keyed by skill slug, not commit, so it can't be pinned).
       */
      resolvedRef?: string;
      cleanup: () => Promise<void>;
    }
  | {
      kind: 'well-known';
      parsed: ParsedSource;
      skills: WellKnownSkill[];
      cleanup: () => Promise<void>;
    };

/** Progress events emitted by resolveSkills so callers (the CLI) can drive a spinner. */
export type ResolveProgressEvent =
  | { type: 'discovering' }
  | { type: 'cloning' }
  | { type: 'cloned' }
  | { type: 'blob-fetching' }
  | { type: 'blob-hit'; count: number }
  | { type: 'blob-fallback' };

export interface ResolveSkillsOptions {
  fullDepth?: boolean;
  /**
   * Whether to discover internal skills. Defaults to whether the source carries
   * an `@skill` selector; the CLI widens this when `--skill` is passed.
   */
  includeInternal?: boolean;
  /**
   * Ref (branch, tag, or commit SHA) to resolve, overriding any ref parsed from
   * the source. {@link install} passes a captured commit SHA here to pin a
   * re-resolve to the exact commit seen during {@link resolve}.
   */
  ref?: string;
  /** CLI opt-in: try the GitHub blob fast-path before cloning. */
  tryBlob?: boolean;
  /** GitHub token provider for blob/tree API calls. */
  getToken?: () => string | null;
  /** Progress hook for a CLI spinner; unused by the programmatic API. */
  onProgress?: (event: ResolveProgressEvent) => void;
}

const noopCleanup = async (): Promise<void> => {};

/**
 * Determines the source identifier to write into lock files.
 * SSH URLs are preserved verbatim; everything else uses the normalized owner/repo form.
 */
export function getLockSource(parsedUrl: string, normalizedSource: string | null): string | null {
  // Preserve SSH URLs in lock files instead of normalizing to owner/repo shorthand.
  // When normalizedSource is used, parseSource() later resolves it to HTTPS,
  // breaking restore for private repos that require SSH authentication.
  const isSSH = parsedUrl.startsWith('git@') || parsedUrl.startsWith('ssh://');
  return isSSH ? parsedUrl : normalizedSource;
}

/**
 * Computes a deterministic SHA-256 hash for a single-file skill (root-level SKILL.md).
 * Mirrors the folder-hash algorithm but for a single in-memory file.
 */
export function computeSingleFileSkillHash(contents: string): string {
  const hash = createHash('sha256');
  hash.update('SKILL.md');
  hash.update(contents);
  return hash.digest('hex');
}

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
  // An explicit ref override (e.g. a pinned commit SHA) supersedes the ref baked
  // into the source string.
  const ref = options.ref ?? parsed.ref;
  // A `@skill` selector narrows discovery; callers can widen via includeInternal.
  const includeInternal = options.includeInternal ?? !!parsed.skillFilter;
  const onProgress = options.onProgress ?? (() => {});
  const narrow = (skills: Skill[]): Skill[] =>
    parsed.skillFilter ? filterSkills(skills, [parsed.skillFilter]) : skills;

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
    onProgress({ type: 'discovering' });
    const skills = await discoverSkills(parsed.localPath!, parsed.subpath, {
      includeInternal,
      fullDepth: options.fullDepth,
    });
    return {
      kind: 'local',
      parsed,
      base: parsed.localPath!,
      skills: narrow(skills),
      cleanup: noopCleanup,
    };
  }

  // GitHub blob fast-path (opt-in): resolve skills without cloning. Skipped when
  // pinning to a commit SHA: the skills.sh download API is keyed by skill slug,
  // not commit, so it can't honor a pin — only a clone can.
  const pinnedToCommit = !!ref && isFullCommitSha(ref);
  if (options.tryBlob && parsed.type === 'github' && !options.fullDepth && !pinnedToCommit) {
    const ownerRepo = getOwnerRepo(parsed);
    if (ownerRepo && isBlobEligible(ownerRepo)) {
      onProgress({ type: 'blob-fetching' });
      const blobResult = await tryBlobInstall(ownerRepo, {
        subpath: parsed.subpath,
        skillFilter: parsed.skillFilter,
        ref,
        getToken: options.getToken,
        includeInternal,
      });
      if (blobResult) {
        const filtered = narrow(blobResult.skills);
        onProgress({ type: 'blob-hit', count: filtered.length });
        return { kind: 'git', parsed, skills: filtered, blobResult, cleanup: noopCleanup };
      }
      onProgress({ type: 'blob-fallback' });
    }
  }

  // git / github / gitlab: clone to a temp dir.
  onProgress({ type: 'cloning' });
  const tempDir = await cloneRepo(parsed.url, ref);
  onProgress({ type: 'cloned' });
  try {
    onProgress({ type: 'discovering' });
    const skills = await discoverSkills(tempDir, parsed.subpath, {
      includeInternal,
      fullDepth: options.fullDepth,
    });
    // Capture the exact commit so callers can pin a later install to it.
    const resolvedRef = (await getHeadSha(tempDir)) ?? undefined;
    return {
      kind: 'git',
      parsed,
      base: tempDir,
      skills: narrow(skills),
      blobResult: null,
      resolvedRef,
      cleanup: () => cleanupTempDir(tempDir),
    };
  } catch (err) {
    await cleanupTempDir(tempDir);
    throw err;
  }
}

export interface CoreInstallResult {
  skill: string;
  agent: string;
  agentType: AgentType;
  subagent?: string;
  success: boolean;
  path: string;
  canonicalPath?: string;
  mode: InstallMode;
  symlinkFailed?: boolean;
  skipped?: boolean;
  error?: string;
  pluginName?: string;
}

export interface InstallGitSkillsArgs {
  parsed: ParsedSource;
  skills: Skill[];
  targets: InstallTarget[];
  base?: string;
  global?: boolean;
  cwd?: string;
  mode?: InstallMode;
  eveSubagentTargets?: Array<string | undefined>;
  blobResult?: BlobInstallResult | null;
  /**
   * Ref that was actually resolved for this install, used for lock metadata.
   */
  lockRef?: string;
}

export async function installGitSkills(
  args: InstallGitSkillsArgs
): Promise<{ results: CoreInstallResult[]; skillFiles: Record<string, string> }> {
  const {
    parsed,
    skills: selectedSkills,
    targets,
    base,
    global: installGlobally = false,
    cwd = process.cwd(),
    mode: installMode = 'symlink',
    eveSubagentTargets = [undefined],
    blobResult = null,
    lockRef,
  } = args;
  const effectiveRef = lockRef ?? parsed.ref;
  const tempDir = parsed.type !== 'local' ? base : undefined;

  const results: CoreInstallResult[] = [];

  for (const skill of selectedSkills) {
    for (const target of targets) {
      const { agent, subagent } = target;
      let result;
      if (blobResult && 'files' in skill) {
        const blobSkill = skill as BlobSkill;
        result = await installBlobSkillForAgent(
          { installName: blobSkill.name, files: blobSkill.files },
          agent,
          { global: installGlobally, cwd, mode: installMode, eveSubagent: subagent }
        );
      } else if (tempDir && skill.path === tempDir && skill.rawContent) {
        result = await installBlobSkillForAgent(
          { installName: skill.name, files: [{ path: 'SKILL.md', contents: skill.rawContent }] },
          agent,
          { global: installGlobally, cwd, mode: installMode, eveSubagent: subagent }
        );
      } else {
        result = await installSkillForAgent(skill, agent, {
          global: installGlobally,
          cwd,
          mode: installMode,
          eveSubagent: subagent,
        });
      }
      results.push({
        skill: getSkillDisplayName(skill),
        agent: targetDisplayName(target),
        agentType: agent,
        subagent,
        pluginName: skill.pluginName,
        ...result,
      });
    }
  }

  const successful = results.filter((r) => r.success);

  // Build skillFiles map: { skillName: repo-relative path to SKILL.md }
  const skillFiles: Record<string, string> = {};
  for (const skill of selectedSkills) {
    if (blobResult && 'repoPath' in skill) {
      skillFiles[skill.name] = (skill as BlobSkill).repoPath;
    } else if (tempDir && skill.path === tempDir) {
      skillFiles[skill.name] = 'SKILL.md';
    } else if (tempDir && skill.path.startsWith(tempDir + sep)) {
      skillFiles[skill.name] =
        skill.path
          .slice(tempDir.length + 1)
          .split(sep)
          .join('/') + '/SKILL.md';
    } else {
      continue;
    }
  }

  const normalizedSource = getOwnerRepo(parsed);
  const lockSource = getLockSource(parsed.url, normalizedSource);

  // Global lock entries (update tracking) with folder hashes.
  if (successful.length > 0 && installGlobally && normalizedSource) {
    const successfulSkillNames = new Set(successful.map((r) => r.skill));
    let cachedTree: Awaited<ReturnType<typeof fetchRepoTree>> | undefined;
    if (parsed.type === 'github' && !blobResult) {
      cachedTree = await fetchRepoTree(normalizedSource, effectiveRef, getGitHubToken);
    }
    for (const skill of selectedSkills) {
      const skillDisplayName = getSkillDisplayName(skill);
      if (!successfulSkillNames.has(skillDisplayName)) continue;
      try {
        let skillFolderHash = '';
        const skillPathValue = skillFiles[skill.name];
        if (blobResult && skillPathValue) {
          const hash = getSkillFolderHashFromTree(blobResult.tree, skillPathValue);
          if (hash) skillFolderHash = hash;
        } else if (parsed.type === 'github' && skillPathValue && cachedTree) {
          const hash = getSkillFolderHashFromTree(cachedTree, skillPathValue);
          if (hash) skillFolderHash = hash;
        } else if (skillPathValue && tempDir) {
          const skillDir = join(tempDir, dirname(skillPathValue));
          const hash = await computeSkillFolderHash(skillDir);
          if (hash) skillFolderHash = hash;
        }
        await addSkillToLock(skill.name, {
          source: lockSource || normalizedSource,
          sourceType: parsed.type,
          sourceUrl: parsed.url,
          ref: effectiveRef,
          skillPath: skillPathValue,
          skillFolderHash,
          pluginName: skill.pluginName,
        });
      } catch {
        // Don't fail installation if lock file update fails
      }
    }
  }

  // Project lock entries.
  if (successful.length > 0 && !installGlobally) {
    const successfulSkillNames = new Set(successful.map((r) => r.skill));
    const eveSubagents = targets.some((t) => t.agent === 'eve')
      ? eveSubagentTargets.map((s) => s ?? '')
      : undefined;
    const recordSubagents =
      !!eveSubagents && (eveSubagents.length > 1 || eveSubagents.some((s) => s !== ''));
    for (const skill of selectedSkills) {
      const skillDisplayName = getSkillDisplayName(skill);
      if (!successfulSkillNames.has(skillDisplayName)) continue;
      try {
        const computedHash =
          blobResult && 'snapshotHash' in skill
            ? (skill as BlobSkill).snapshotHash
            : tempDir && skill.path === tempDir && skill.rawContent
              ? computeSingleFileSkillHash(skill.rawContent)
              : await computeSkillFolderHash(skill.path);
        const skillPathValue = skillFiles[skill.name];
        await addSkillToLocalLock(
          skill.name,
          {
            source: lockSource || parsed.url,
            ref: effectiveRef,
            sourceType: parsed.type,
            ...(skillPathValue && { skillPath: skillPathValue }),
            computedHash,
            ...(recordSubagents && { subagents: eveSubagents }),
          },
          cwd
        );
      } catch {
        // Don't fail installation if lock file update fails
      }
    }
  }

  return { results, skillFiles };
}

export interface InstallWellKnownArgs {
  skills: WellKnownSkill[];
  agents: AgentType[];
  sourceIdentifier: string;
  global?: boolean;
  cwd?: string;
  mode?: InstallMode;
}

export async function installWellKnownSkills(
  args: InstallWellKnownArgs
): Promise<{ results: CoreInstallResult[]; skillFiles: Record<string, string> }> {
  const {
    skills: selectedSkills,
    agents: targetAgents,
    sourceIdentifier,
    global: installGlobally = false,
    cwd = process.cwd(),
    mode: installMode = 'symlink',
  } = args;

  const results: CoreInstallResult[] = [];
  for (const skill of selectedSkills) {
    for (const agent of targetAgents) {
      const result = await installWellKnownSkillForAgent(skill, agent, {
        global: installGlobally,
        cwd,
        mode: installMode,
      });
      results.push({
        skill: skill.installName,
        agent: agents[agent].displayName,
        agentType: agent,
        ...result,
      });
    }
  }

  const successful = results.filter((r) => r.success);

  const skillFiles: Record<string, string> = {};
  for (const skill of selectedSkills) {
    skillFiles[skill.installName] = skill.sourceUrl;
  }

  if (successful.length > 0 && installGlobally) {
    const successfulSkillNames = new Set(successful.map((r) => r.skill));
    for (const skill of selectedSkills) {
      if (!successfulSkillNames.has(skill.installName)) continue;
      try {
        await addSkillToLock(skill.installName, {
          source: sourceIdentifier,
          sourceType: 'well-known',
          sourceUrl: skill.sourceUrl,
          skillFolderHash: '',
        });
      } catch {
        // Don't fail installation if lock file update fails
      }
    }
  }

  if (successful.length > 0 && !installGlobally) {
    const successfulSkillNames = new Set(successful.map((r) => r.skill));
    for (const skill of selectedSkills) {
      if (!successfulSkillNames.has(skill.installName)) continue;
      try {
        const matchingResult = successful.find((r) => r.skill === skill.installName);
        const installDir = matchingResult?.canonicalPath || matchingResult?.path;
        if (installDir) {
          const computedHash = await computeSkillFolderHash(installDir);
          await addSkillToLocalLock(
            skill.installName,
            { source: sourceIdentifier, sourceType: 'well-known', computedHash },
            cwd
          );
        }
      } catch {
        // Don't fail installation if lock file update fails
      }
    }
  }

  return { results, skillFiles };
}
