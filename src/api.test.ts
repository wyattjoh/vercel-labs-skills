import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, rmSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { resolve } from './api.ts';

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
