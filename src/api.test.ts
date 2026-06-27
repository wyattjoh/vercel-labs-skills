import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, rmSync, mkdirSync, writeFileSync } from 'fs';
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
