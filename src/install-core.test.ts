import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, rmSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { resolveSkills } from './install-core.ts';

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
