import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, rmSync, mkdirSync, writeFileSync, readFileSync, realpathSync } from 'fs';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { tmpdir } from 'os';
import { resolve, install } from './api.ts';
import { getHeadSha, isFullCommitSha } from './git.ts';
import { wellKnownProvider, type WellKnownSkill } from './providers/wellknown.ts';

function writeSkill(dir: string, name: string, description: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`
  );
}

describe('resolve', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `skills-api-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
  });

  it('returns serializable descriptors for a local source', async () => {
    writeSkill(join(testDir, 'skills', 'alpha'), 'alpha', 'First skill');

    const skills = await resolve(testDir);
    expect(skills).toHaveLength(1);
    const alpha = skills[0]!;
    expect(alpha.kind).toBe('local');
    expect(alpha.name).toBe('alpha');
    expect(alpha.description).toBe('First skill');
    expect(alpha.source).toBe(testDir);
    expect(alpha.subpath).toBe('skills/alpha');
    // Descriptor must survive JSON round-trip (no live handles).
    expect(JSON.parse(JSON.stringify(alpha))).toEqual(alpha);
  });

  it('stores an absolute source for relative local paths', async () => {
    const relativeName = './relative-source';
    const sourceDir = join(testDir, relativeName);
    const installDir = join(testDir, 'install-target');
    mkdirSync(installDir, { recursive: true });
    writeSkill(join(sourceDir, 'skills', 'alpha'), 'alpha', 'First skill');

    const originalCwd = process.cwd();
    try {
      process.chdir(testDir);
      const skills = await resolve(relativeName);
      expect(skills[0]!.source).toBe(realpathSync(sourceDir));

      process.chdir(tmpdir());
      const report = await install({
        skills,
        agents: ['claude-code'],
        cwd: installDir,
        mode: 'copy',
      });

      expect(report.results.every((r) => r.success)).toBe(true);
      expect(existsSync(join(installDir, '.claude', 'skills', 'alpha', 'SKILL.md'))).toBe(true);
    } finally {
      process.chdir(originalCwd);
    }
  });
});

describe('install', () => {
  let srcDir: string;
  let destDir: string;

  beforeEach(() => {
    srcDir = join(tmpdir(), `skills-src-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    destDir = join(tmpdir(), `skills-dest-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(destDir, { recursive: true });
  });

  afterEach(() => {
    for (const d of [srcDir, destDir]) {
      if (existsSync(d)) rmSync(d, { recursive: true, force: true });
    }
  });

  it('installs resolved skills into a project and records a lock', async () => {
    writeSkill(join(srcDir, 'skills', 'alpha'), 'alpha', 'First skill');
    const resolved = await resolve(srcDir);

    const report = await install({
      skills: resolved,
      agents: ['claude-code'],
      cwd: destDir,
      mode: 'copy',
    });

    expect(report.skills).toHaveLength(1);
    expect(report.results.length).toBeGreaterThan(0);
    expect(report.results.every((r) => r.success)).toBe(true);
    expect(report.results[0]!.agent).toBe('claude-code');
    expect(existsSync(join(destDir, 'skills-lock.json'))).toBe(true);
  });

  it('is idempotent: re-installing the same skill overwrites without error', async () => {
    writeSkill(join(srcDir, 'skills', 'alpha'), 'alpha', 'First skill');
    const resolved = await resolve(srcDir);
    await install({ skills: resolved, agents: ['claude-code'], cwd: destDir, mode: 'copy' });
    const report = await install({
      skills: resolved,
      agents: ['claude-code'],
      cwd: destDir,
      mode: 'copy',
    });
    expect(report.results.every((r) => r.success)).toBe(true);
  });

  it('reports entries for every descriptor even when two resolve to the same skill', async () => {
    writeSkill(join(srcDir, 'skills', 'alpha'), 'alpha', 'First skill');
    const resolved = await resolve(srcDir);
    expect(resolved).toHaveLength(1);
    const bySubpath = resolved[0]!;
    // A second descriptor for the same skill that matches by name only (no
    // subpath). It has a distinct dedupe key, so both survive dedupe and must
    // each produce their own report entry rather than collapsing to one.
    const byName = { ...bySubpath, subpath: undefined };

    const report = await install({
      skills: [bySubpath, byName],
      agents: ['claude-code'],
      cwd: destDir,
      mode: 'copy',
    });

    expect(report.skills).toHaveLength(2);
    expect(report.results).toHaveLength(2);
    expect(report.results.every((r) => r.success && r.agent === 'claude-code')).toBe(true);
  });

  it('reports a failed entry when an agent has no global directory', async () => {
    writeSkill(join(srcDir, 'skills', 'alpha'), 'alpha', 'First skill');
    const resolved = await resolve(srcDir);
    // eve has globalSkillsDir: undefined, so a global install produces a failure result entry.
    const report = await install({
      skills: resolved,
      agents: ['eve'],
      global: true,
      cwd: destDir,
      mode: 'copy',
    });
    expect(report.results.some((r) => !r.success && r.error)).toBe(true);
  });

  it('fans out one failed entry per agent when a descriptor cannot be matched at install time', async () => {
    writeSkill(join(srcDir, 'skills', 'beta'), 'beta', 'Second skill');
    const resolved = await resolve(srcDir);

    // Mutate the descriptor so subpath and name won't match anything in the source.
    const unmatched = resolved.map((d) => ({
      ...d,
      subpath: 'skills/nonexistent',
      name: 'nonexistent',
    }));

    const report = await install({
      skills: unmatched,
      agents: ['claude-code', 'cursor'],
      cwd: destDir,
      mode: 'copy',
    });

    // One failed entry per requested agent, not a single fake 'universal' sentinel.
    expect(report.results).toHaveLength(2);
    expect(report.results.every((r) => !r.success)).toBe(true);
    expect(report.results.map((r) => r.agent)).toEqual(
      expect.arrayContaining(['claude-code', 'cursor'])
    );
    expect(report.results.some((r) => r.agent === 'universal')).toBe(false);
  });

  it('reports failed entries (without throwing) when a source cannot be resolved, while other sources still install', async () => {
    writeSkill(join(srcDir, 'skills', 'alpha'), 'alpha', 'First skill');
    const good = await resolve(srcDir);

    // A descriptor pointing at a source that resolveSkills() will reject.
    const missingSource = join(srcDir, 'does-not-exist');
    const bad = good.map((d) => ({ ...d, source: missingSource }));

    const report = await install({
      skills: [...good, ...bad],
      agents: ['claude-code'],
      cwd: destDir,
      mode: 'copy',
    });

    const goodEntries = report.results.filter((r) => r.skill.source === srcDir);
    const badEntries = report.results.filter((r) => r.skill.source === missingSource);

    expect(goodEntries.length).toBeGreaterThan(0);
    expect(goodEntries.every((r) => r.success)).toBe(true);
    expect(badEntries.length).toBeGreaterThan(0);
    expect(
      badEntries.every((r) => !r.success && r.error?.includes('Failed to resolve source'))
    ).toBe(true);
  });
});

describe('well-known install path', () => {
  let destDir: string;

  beforeEach(() => {
    destDir = join(tmpdir(), `skills-wk-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(destDir, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (existsSync(destDir)) rmSync(destDir, { recursive: true, force: true });
  });

  it('resolves and installs a well-known skill via mocked provider', async () => {
    const skillContent =
      '---\nname: Test Skill\ndescription: A synthetic test skill\n---\n\n# Test Skill\n';
    const mockSkill: WellKnownSkill = {
      name: 'Test Skill',
      description: 'A synthetic test skill',
      content: skillContent,
      installName: 'test-skill',
      sourceUrl: 'https://example.com/.well-known/agent-skills/test-skill/SKILL.md',
      files: new Map([['SKILL.md', skillContent]]),
      indexEntry: {
        name: 'test-skill',
        description: 'A synthetic test skill',
        files: ['SKILL.md'],
      },
    };

    vi.spyOn(wellKnownProvider, 'fetchAllSkills').mockResolvedValue([mockSkill]);

    const resolved = await resolve('https://example.com');
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.kind).toBe('well-known');
    expect(resolved[0]!.name).toBe('Test Skill');
    expect(resolved[0]!.installName).toBe('test-skill');

    const report = await install({
      skills: resolved,
      agents: ['claude-code'],
      cwd: destDir,
      mode: 'copy',
    });

    expect(report.results.length).toBeGreaterThan(0);
    expect(report.results.every((r) => r.success)).toBe(true);
    // Well-known copy mode installs to <cwd>/<agent.skillsDir>/<installName>.
    expect(existsSync(join(destDir, '.claude', 'skills', 'test-skill'))).toBe(true);
  });
});

describe('isFullCommitSha', () => {
  it('recognizes full 40-char SHAs and rejects branches/short SHAs', () => {
    expect(isFullCommitSha('a'.repeat(40))).toBe(true);
    expect(isFullCommitSha('0123456789abcdef0123456789ABCDEF01234567')).toBe(true);
    expect(isFullCommitSha('main')).toBe(false);
    expect(isFullCommitSha('v1.2.3')).toBe(false);
    expect(isFullCommitSha('abc1234')).toBe(false); // short SHA
    expect(isFullCommitSha('z'.repeat(40))).toBe(false); // non-hex
  });
});

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    stdio: ['ignore', 'pipe', 'ignore'],
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  }).trim();
}

describe('getHeadSha', () => {
  let dir: string;

  beforeEach(() => {
    dir = join(tmpdir(), `skills-head-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  });

  it('returns the checked-out commit SHA of a git repo', async () => {
    git(['init', '-q'], dir);
    git(['config', 'user.email', 't@e.st'], dir);
    git(['config', 'user.name', 'Test'], dir);
    writeFileSync(join(dir, 'f.txt'), 'hi');
    git(['add', '.'], dir);
    git(['commit', '-q', '-m', 'init'], dir);

    const sha = await getHeadSha(dir);
    expect(sha).toBe(git(['rev-parse', 'HEAD'], dir));
    expect(isFullCommitSha(sha!)).toBe(true);
  }, 15000);

  it('returns null for a non-git directory', async () => {
    expect(await getHeadSha(dir)).toBeNull();
  });
});

describe('ref pinning (clone path)', () => {
  let root: string;
  let bare: string;
  let work: string;
  let dest: string;

  beforeEach(() => {
    root = join(tmpdir(), `skills-pin-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    bare = join(root, 'remote.git');
    work = join(root, 'work');
    dest = join(root, 'project');
    mkdirSync(bare, { recursive: true });
    mkdirSync(work, { recursive: true });
    mkdirSync(dest, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  });

  it('pins install to the commit captured at resolve, even after the branch moves', async () => {
    // Bare repo used as the canonical remote. Allow fetching a reachable commit
    // by SHA over the local transport so the pinned re-fetch works hermetically.
    git(['init', '-q', '--bare', '--initial-branch=main'], bare);
    git(['config', 'uploadpack.allowReachableSHA1InWant', 'true'], bare);

    git(['init', '-q', '--initial-branch=main'], work);
    git(['config', 'user.email', 't@e.st'], work);
    git(['config', 'user.name', 'Test'], work);
    git(['remote', 'add', 'origin', bare], work);

    // v1: first commit, push to main.
    writeSkill(join(work, 'skills', 'alpha'), 'alpha', 'v1');
    git(['add', '.'], work);
    git(['commit', '-q', '-m', 'v1'], work);
    git(['push', '-q', 'origin', 'main'], work);
    const sha1 = git(['rev-parse', 'HEAD'], work);

    const source = `file://${bare}`;
    const resolved = await resolve(source);
    expect(resolved).toHaveLength(1);
    // The descriptor pins the exact commit the clone checked out.
    expect(resolved[0]!.ref).toBe(sha1);
    expect(isFullCommitSha(resolved[0]!.ref!)).toBe(true);

    // v2: move main forward with different content.
    writeSkill(join(work, 'skills', 'alpha'), 'alpha', 'v2');
    git(['add', '.'], work);
    git(['commit', '-q', '-m', 'v2'], work);
    git(['push', '-q', 'origin', 'main'], work);
    expect(git(['rev-parse', 'HEAD'], work)).not.toBe(sha1);

    const report = await install({
      skills: resolved,
      agents: ['claude-code'],
      cwd: dest,
      mode: 'copy',
    });
    expect(report.results.every((r) => r.success)).toBe(true);

    // Pinned to sha1, so the installed SKILL.md is v1 content, not the v2 tip.
    const installed = readFileSync(join(dest, '.claude', 'skills', 'alpha', 'SKILL.md'), 'utf8');
    expect(installed).toContain('description: v1');
    expect(installed).not.toContain('description: v2');

    // Control: re-resolving now follows the moved branch to the v2 tip.
    const reresolved = await resolve(source);
    expect(reresolved[0]!.description).toBe('v2');
  }, 30000); // real git clones over the local transport; generous under parallel load

  it('preserves descriptors for the same skill captured at different commits', async () => {
    git(['init', '-q', '--bare', '--initial-branch=main'], bare);
    git(['config', 'uploadpack.allowReachableSHA1InWant', 'true'], bare);

    git(['init', '-q', '--initial-branch=main'], work);
    git(['config', 'user.email', 't@e.st'], work);
    git(['config', 'user.name', 'Test'], work);
    git(['remote', 'add', 'origin', bare], work);

    writeSkill(join(work, 'skills', 'alpha'), 'alpha', 'v1');
    git(['add', '.'], work);
    git(['commit', '-q', '-m', 'v1'], work);
    git(['push', '-q', 'origin', 'main'], work);

    const source = `file://${bare}`;
    const alphaV1 = (await resolve(source))[0]!;

    writeSkill(join(work, 'skills', 'alpha'), 'alpha', 'v2');
    git(['add', '.'], work);
    git(['commit', '-q', '-m', 'v2'], work);
    git(['push', '-q', 'origin', 'main'], work);

    const alphaV2 = (await resolve(source))[0]!;
    expect(alphaV1.ref).not.toBe(alphaV2.ref);

    const report = await install({
      skills: [alphaV1, alphaV2],
      agents: ['claude-code'],
      cwd: dest,
      mode: 'copy',
    });

    expect(report.skills).toHaveLength(2);
    expect(report.results).toHaveLength(2);
    expect(report.results.every((r) => r.success)).toBe(true);
  }, 30000);

  it('installs descriptors from the same source using each descriptor pinned ref', async () => {
    git(['init', '-q', '--bare', '--initial-branch=main'], bare);
    git(['config', 'uploadpack.allowReachableSHA1InWant', 'true'], bare);

    git(['init', '-q', '--initial-branch=main'], work);
    git(['config', 'user.email', 't@e.st'], work);
    git(['config', 'user.name', 'Test'], work);
    git(['remote', 'add', 'origin', bare], work);

    writeSkill(join(work, 'skills', 'alpha'), 'alpha', 'v1');
    git(['add', '.'], work);
    git(['commit', '-q', '-m', 'v1'], work);
    git(['push', '-q', 'origin', 'main'], work);

    const source = `file://${bare}`;
    const alphaV1 = (await resolve(source))[0]!;

    writeSkill(join(work, 'skills', 'beta'), 'beta', 'v2');
    git(['add', '.'], work);
    git(['commit', '-q', '-m', 'v2'], work);
    git(['push', '-q', 'origin', 'main'], work);

    const betaV2 = (await resolve(source)).find((skill) => skill.name === 'beta')!;

    const report = await install({
      skills: [alphaV1, betaV2],
      agents: ['claude-code'],
      cwd: dest,
      mode: 'copy',
    });

    expect(report.results).toHaveLength(2);
    expect(report.results.every((r) => r.success)).toBe(true);
    expect(readFileSync(join(dest, '.claude', 'skills', 'alpha', 'SKILL.md'), 'utf8')).toContain(
      'description: v1'
    );
    expect(readFileSync(join(dest, '.claude', 'skills', 'beta', 'SKILL.md'), 'utf8')).toContain(
      'description: v2'
    );
  }, 30000);
});

describe('eve subagents', () => {
  let srcDir: string;
  let destDir: string;

  beforeEach(() => {
    srcDir = join(tmpdir(), `skills-eve-src-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    destDir = join(tmpdir(), `skills-eve-dst-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(destDir, { recursive: true });
  });

  afterEach(() => {
    for (const d of [srcDir, destDir]) {
      if (existsSync(d)) rmSync(d, { recursive: true, force: true });
    }
  });

  it('fans a skill out to Eve root and named subagents', async () => {
    writeSkill(join(srcDir, 'skills', 'alpha'), 'alpha', 'First skill');
    const resolved = await resolve(srcDir);

    const report = await install({
      skills: resolved,
      agents: ['eve'],
      eveSubagents: ['root', 'research'],
      cwd: destDir,
      mode: 'copy',
    });

    expect(report.results).toHaveLength(2);
    expect(report.results.every((r) => r.success && r.agent === 'eve')).toBe(true);

    const rootEntry = report.results.find((r) => r.subagent === undefined);
    const subEntry = report.results.find((r) => r.subagent === 'research');
    expect(rootEntry).toBeDefined();
    expect(subEntry).toBeDefined();

    // Root installs under agent/skills; the subagent under agent/subagents/<name>/skills.
    expect(existsSync(join(destDir, 'agent', 'skills', 'alpha', 'SKILL.md'))).toBe(true);
    expect(
      existsSync(join(destDir, 'agent', 'subagents', 'research', 'skills', 'alpha', 'SKILL.md'))
    ).toBe(true);
  });

  it('ignores eveSubagents for non-Eve agents', async () => {
    writeSkill(join(srcDir, 'skills', 'alpha'), 'alpha', 'First skill');
    const resolved = await resolve(srcDir);

    const report = await install({
      skills: resolved,
      agents: ['claude-code'],
      eveSubagents: ['research'],
      cwd: destDir,
      mode: 'copy',
    });

    // One entry, no subagent dimension for a non-Eve agent.
    expect(report.results).toHaveLength(1);
    expect(report.results[0]!.agent).toBe('claude-code');
    expect(report.results[0]!.subagent).toBeUndefined();
    expect(report.results[0]!.success).toBe(true);
  });

  it('installs a root-level cloned skill into named Eve subagents', async () => {
    const bare = join(srcDir, 'remote.git');
    const work = join(srcDir, 'work');
    mkdirSync(bare, { recursive: true });
    git(['init', '-q', '--bare', '--initial-branch=main'], bare);
    git(['config', 'uploadpack.allowReachableSHA1InWant', 'true'], bare);

    mkdirSync(work, { recursive: true });
    git(['init', '-q', '--initial-branch=main'], work);
    git(['config', 'user.email', 't@e.st'], work);
    git(['config', 'user.name', 'Test'], work);
    git(['remote', 'add', 'origin', bare], work);
    writeSkill(work, 'root-skill', 'Root level skill');
    git(['add', '.'], work);
    git(['commit', '-q', '-m', 'root skill'], work);
    git(['push', '-q', 'origin', 'main'], work);

    const resolved = await resolve(`file://${bare}`);
    expect(resolved[0]!.subpath).toBeUndefined();

    const report = await install({
      skills: resolved,
      agents: ['eve'],
      eveSubagents: ['research'],
      cwd: destDir,
      mode: 'copy',
    });

    expect(report.results).toHaveLength(1);
    expect(report.results[0]!.success).toBe(true);
    expect(report.results[0]!.subagent).toBe('research');
    expect(
      existsSync(
        join(destDir, 'agent', 'subagents', 'research', 'skills', 'root-skill', 'SKILL.md')
      )
    ).toBe(true);
    expect(existsSync(join(destDir, 'agent', 'skills', 'root-skill', 'SKILL.md'))).toBe(false);
  }, 30000);
});
