import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, rmSync, mkdirSync, writeFileSync, readFileSync, realpathSync } from 'fs';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { tmpdir } from 'os';
import { resolve, install } from './api.ts';
import { wellKnownProvider, type WellKnownSkill } from './providers/wellknown.ts';

function writeSkill(dir: string, name: string, description: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`
  );
}

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    stdio: ['ignore', 'pipe', 'ignore'],
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  }).trim();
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

  it('returns display metadata for a local source', async () => {
    writeSkill(join(testDir, 'skills', 'alpha'), 'alpha', 'First skill');

    const handle = await resolve(testDir);
    expect(handle.skills).toHaveLength(1);
    const alpha = handle.skills[0]!;
    expect(alpha.kind).toBe('local');
    expect(alpha.name).toBe('alpha');
    expect(alpha.description).toBe('First skill');
    expect(alpha.source).toBe(testDir);
    await handle.cleanup();
  });

  it('throws when the source cannot be resolved', async () => {
    const missing = join(testDir, 'does-not-exist');
    await expect(resolve(missing)).rejects.toThrow();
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
      const handle = await resolve(relativeName);
      expect(handle.skills[0]!.source).toBe(realpathSync(sourceDir));

      process.chdir(tmpdir());
      const report = await install(handle, {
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
    const handle = await resolve(srcDir);

    const report = await install(handle, {
      agents: ['claude-code'],
      cwd: destDir,
      mode: 'copy',
    });

    expect(report.skills).toHaveLength(1);
    expect(report.results.length).toBeGreaterThan(0);
    expect(report.results.every((r) => r.success)).toBe(true);
    expect(report.results[0]!.agent).toBe('claude-code');
    expect(report.results[0]!.skill.name).toBe('alpha');
    expect(existsSync(join(destDir, 'skills-lock.json'))).toBe(true);
  });

  it('installs into multiple agents', async () => {
    writeSkill(join(srcDir, 'skills', 'alpha'), 'alpha', 'First skill');
    const handle = await resolve(srcDir);

    const report = await install(handle, {
      agents: ['claude-code', 'cursor'],
      cwd: destDir,
      mode: 'copy',
    });

    expect(report.results).toHaveLength(2);
    expect(report.results.every((r) => r.success)).toBe(true);
    expect(report.results.map((r) => r.agent)).toEqual(
      expect.arrayContaining(['claude-code', 'cursor'])
    );
  });

  it('installs only the selected subset of resolved skills', async () => {
    writeSkill(join(srcDir, 'skills', 'alpha'), 'alpha', 'First skill');
    writeSkill(join(srcDir, 'skills', 'beta'), 'beta', 'Second skill');
    const handle = await resolve(srcDir);
    expect(handle.skills).toHaveLength(2);

    const beta = handle.skills.find((s) => s.name === 'beta')!;
    const report = await install(handle, {
      skills: [beta],
      agents: ['claude-code'],
      cwd: destDir,
      mode: 'copy',
    });

    expect(report.skills).toHaveLength(1);
    expect(report.skills[0]!.name).toBe('beta');
    expect(report.results.every((r) => r.success && r.skill.name === 'beta')).toBe(true);
    expect(existsSync(join(destDir, '.claude', 'skills', 'beta', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(destDir, '.claude', 'skills', 'alpha', 'SKILL.md'))).toBe(false);
  });

  it('is idempotent for a local source: re-installing overwrites without error', async () => {
    writeSkill(join(srcDir, 'skills', 'alpha'), 'alpha', 'First skill');
    const handle = await resolve(srcDir);
    await install(handle, { agents: ['claude-code'], cwd: destDir, mode: 'copy' });
    const report = await install(handle, {
      agents: ['claude-code'],
      cwd: destDir,
      mode: 'copy',
    });
    expect(report.results.every((r) => r.success)).toBe(true);
  });

  it('reports a failed entry when an agent has no global directory', async () => {
    writeSkill(join(srcDir, 'skills', 'alpha'), 'alpha', 'First skill');
    const handle = await resolve(srcDir);
    // eve has globalSkillsDir: undefined, so a global install produces a failure result entry.
    const report = await install(handle, {
      agents: ['eve'],
      global: true,
      cwd: destDir,
      mode: 'copy',
    });
    expect(report.results.some((r) => !r.success && r.error)).toBe(true);
  });

  it('cleanup() is safe to call without installing and is idempotent', async () => {
    writeSkill(join(srcDir, 'skills', 'alpha'), 'alpha', 'First skill');
    const handle = await resolve(srcDir);
    await handle.cleanup();
    await handle.cleanup();
    // Display metadata is plain data and survives cleanup.
    expect(handle.skills[0]!.name).toBe('alpha');
  });

  it('maps every result entry to its own resolved descriptor', async () => {
    writeSkill(join(srcDir, 'skills', 'alpha'), 'alpha', 'First skill');
    writeSkill(join(srcDir, 'skills', 'beta'), 'beta', 'Second skill');
    const handle = await resolve(srcDir);

    const report = await install(handle, {
      agents: ['claude-code'],
      cwd: destDir,
      mode: 'copy',
    });

    // Each result's descriptor is the exact handle descriptor for that skill
    // (the index-based correlation), not a name-keyed lookup.
    expect(report.results).toHaveLength(2);
    for (const r of report.results) {
      const match = handle.skills.find((s) => s.name === r.skill.name);
      expect(r.skill).toBe(match);
    }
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

    const handle = await resolve('https://example.com');
    expect(handle.skills).toHaveLength(1);
    expect(handle.skills[0]!.kind).toBe('well-known');
    expect(handle.skills[0]!.name).toBe('Test Skill');

    const report = await install(handle, {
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

describe('install reads from the live checkout', () => {
  let root: string;
  let bare: string;
  let work: string;
  let dest: string;

  beforeEach(() => {
    root = join(tmpdir(), `skills-live-${Date.now()}-${Math.random().toString(36).slice(2)}`);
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

  it('installs the bytes captured at resolve, not a re-resolved branch tip', async () => {
    git(['init', '-q', '--bare', '--initial-branch=main'], bare);

    git(['init', '-q', '--initial-branch=main'], work);
    git(['config', 'user.email', 't@e.st'], work);
    git(['config', 'user.name', 'Test'], work);
    git(['remote', 'add', 'origin', bare], work);

    // v1: first commit, push to main.
    writeSkill(join(work, 'skills', 'alpha'), 'alpha', 'v1');
    git(['add', '.'], work);
    git(['commit', '-q', '-m', 'v1'], work);
    git(['push', '-q', 'origin', 'main'], work);

    const source = `file://${bare}`;
    const handle = await resolve(source);
    expect(handle.skills).toHaveLength(1);

    // v2: move main forward with different content after resolve captured v1.
    writeSkill(join(work, 'skills', 'alpha'), 'alpha', 'v2');
    git(['add', '.'], work);
    git(['commit', '-q', '-m', 'v2'], work);
    git(['push', '-q', 'origin', 'main'], work);

    const report = await install(handle, {
      agents: ['claude-code'],
      cwd: dest,
      mode: 'copy',
    });
    expect(report.results.every((r) => r.success)).toBe(true);

    // install() used the checkout captured at resolve, so the installed content
    // is v1, not the v2 tip that resolve() never saw.
    const installed = readFileSync(join(dest, '.claude', 'skills', 'alpha', 'SKILL.md'), 'utf8');
    expect(installed).toContain('description: v1');
    expect(installed).not.toContain('description: v2');
  }, 30000); // real git clone over the local transport; generous under parallel load

  it('throws on a second install of a clone-backed handle', async () => {
    git(['init', '-q', '--bare', '--initial-branch=main'], bare);
    git(['init', '-q', '--initial-branch=main'], work);
    git(['config', 'user.email', 't@e.st'], work);
    git(['config', 'user.name', 'Test'], work);
    git(['remote', 'add', 'origin', bare], work);
    writeSkill(join(work, 'skills', 'alpha'), 'alpha', 'v1');
    git(['add', '.'], work);
    git(['commit', '-q', '-m', 'v1'], work);
    git(['push', '-q', 'origin', 'main'], work);

    const handle = await resolve(`file://${bare}`);
    const first = await install(handle, { agents: ['claude-code'], cwd: dest, mode: 'copy' });
    expect(first.results.every((r) => r.success)).toBe(true);

    // The clone's temp dir was released after the first install, so reusing the
    // handle must fail loudly rather than installing nothing or stale bytes.
    await expect(
      install(handle, { agents: ['claude-code'], cwd: dest, mode: 'copy' })
    ).rejects.toThrow(/already been consumed/);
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
    const handle = await resolve(srcDir);

    const report = await install(handle, {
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
    const handle = await resolve(srcDir);

    const report = await install(handle, {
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

  it('installs a root-level skill into a named Eve subagent only', async () => {
    writeSkill(srcDir, 'root-skill', 'Root level skill');
    const handle = await resolve(srcDir);
    expect(handle.skills).toHaveLength(1);

    const report = await install(handle, {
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
  });
});
