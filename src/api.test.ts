import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, rmSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { resolve, install } from './api.ts';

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
});
