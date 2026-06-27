import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, rmSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  resolveSkills,
  installGitSkills,
  installWellKnownSkills,
  buildInstallTargets,
  getLockSource,
} from './install-core.ts';
import { parseSource } from './source-parser.ts';
import { discoverSkills } from './skills.ts';
import type { WellKnownSkill } from './providers/wellknown.ts';

function writeSkill(dir: string, name: string, description: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`
  );
}

describe('resolveSkills', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `skills-core-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
  });

  it('resolves skills from a local directory', async () => {
    writeSkill(join(testDir, 'skills', 'alpha'), 'alpha', 'First skill');
    writeSkill(join(testDir, 'skills', 'beta'), 'beta', 'Second skill');

    const result = await resolveSkills(testDir);
    expect(result.kind).toBe('local');
    const names = result.skills.map((s) => s.name).sort();
    expect(names).toEqual(['alpha', 'beta']);
    await result.cleanup();
  });
});

describe('install cores', () => {
  it('installs a local skill (copy mode) and records a project lock entry', async () => {
    const testDir = join(
      tmpdir(),
      `skills-core-install-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });

    try {
      writeSkill(join(testDir, 'skills', 'gamma'), 'gamma', 'Third skill');
      const dest = join(testDir, 'project');
      mkdirSync(dest, { recursive: true });

      const parsed = parseSource(testDir);
      const skills = await discoverSkills(parsed.localPath!, parsed.subpath, {});
      const { results } = await installGitSkills({
        parsed,
        skills,
        base: parsed.localPath!,
        targets: buildInstallTargets(['claude-code'], [undefined]),
        cwd: dest,
        mode: 'copy',
      });

      expect(results.every((r) => r.success)).toBe(true);
      // Copy-mode project install writes claude-code skills under .claude/skills/<name>
      // relative to the passed cwd (dest).
      expect(existsSync(join(dest, '.claude', 'skills', 'gamma', 'SKILL.md'))).toBe(true);
      // skills-lock.json for the project scope is written under dest.
      expect(existsSync(join(dest, 'skills-lock.json'))).toBe(true);
    } finally {
      if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('installs a well-known skill (copy mode)', async () => {
    const testDir = join(
      tmpdir(),
      `skills-core-wk-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });

    try {
      const dest = join(testDir, 'wk-project');
      mkdirSync(dest, { recursive: true });
      const skill: WellKnownSkill = {
        name: 'delta',
        description: 'WK skill',
        content: `---\nname: delta\ndescription: WK skill\n---\n\n# delta\n`,
        installName: 'delta',
        sourceUrl: 'https://example.com/.well-known/agent-skills/delta',
        files: new Map([['SKILL.md', `---\nname: delta\ndescription: WK skill\n---\n`]]),
        indexEntry: { name: 'delta', description: 'WK skill', files: ['SKILL.md'] },
      } as WellKnownSkill;

      const { results } = await installWellKnownSkills({
        skills: [skill],
        agents: ['claude-code'],
        sourceIdentifier: 'example.com',
        cwd: dest,
        mode: 'copy',
      });
      expect(results.every((r) => r.success)).toBe(true);
      // Copy-mode project install writes claude-code skills under .claude/skills/<name>
      // relative to the passed cwd (dest).
      expect(existsSync(join(dest, '.claude', 'skills', 'delta', 'SKILL.md'))).toBe(true);
    } finally {
      if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
    }
  });
});

describe('getLockSource', () => {
  it('preserves git@ SSH URLs for lock files', () => {
    expect(getLockSource('git@github.com:owner/repo.git', 'owner/repo')).toBe(
      'git@github.com:owner/repo.git'
    );
  });

  it('preserves ssh:// SSH URLs for lock files', () => {
    expect(getLockSource('ssh://git@stash.myrepo.com:7999/my/skills.git', 'my/skills')).toBe(
      'ssh://git@stash.myrepo.com:7999/my/skills.git'
    );
  });

  it('keeps normalized owner/repo for non-SSH remotes', () => {
    expect(getLockSource('https://github.com/owner/repo.git', 'owner/repo')).toBe('owner/repo');
  });
});
