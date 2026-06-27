import { execSync } from 'child_process';
import { join } from 'path';
import { stripTerminalEscapes } from './sanitize.ts';

// const PROJECT_ROOT = join(import.meta.dirname, '..');
const CLI_PATH = join(import.meta.dirname, 'cli.ts');

/**
 * Env vars @vercel/detect-agent reads to decide it is running inside an AI
 * agent. The integration tests spawn the real CLI, which inherits this
 * process's environment, so when the suite itself runs inside an agent (Claude
 * Code, Cursor, Codex, etc.) the CLI detects an agent and suppresses the
 * human-facing banner and interactive prompts, breaking any test that asserts
 * them. Blanking these vars gives a deterministic non-agent baseline; setting an
 * already-absent var to '' is a no-op, so this is safe in plain CI too. Keep in
 * sync with @vercel/detect-agent's determineAgent().
 */
export const AGENT_ENV_OVERRIDES: Record<string, string> = {
  AI_AGENT: '',
  ANTIGRAVITY_AGENT: '',
  AUGMENT_AGENT: '',
  CLAUDE_CODE: '',
  CLAUDE_CODE_IS_COWORK: '',
  CLAUDECODE: '',
  CODEX_CI: '',
  CODEX_SANDBOX: '',
  CODEX_THREAD_ID: '',
  COPILOT_ALLOW_ALL: '',
  COPILOT_GITHUB_TOKEN: '',
  COPILOT_MODEL: '',
  CURSOR_AGENT: '',
  CURSOR_EXTENSION_HOST_ROLE: '',
  CURSOR_TRACE_ID: '',
  GEMINI_CLI: '',
  OPENCODE_CLIENT: '',
  REPL_ID: '',
};

export function stripAnsi(str: string): string {
  return stripTerminalEscapes(str);
}

export function stripLogo(str: string): string {
  return str
    .split('\n')
    .filter((line) => !line.includes('███') && !line.includes('╔') && !line.includes('╚'))
    .join('\n')
    .replace(/^\n+/, '');
}

export function hasLogo(str: string): boolean {
  return str.includes('███') || str.includes('╔') || str.includes('╚');
}

export function runCli(
  args: string[],
  cwd?: string,
  env?: Record<string, string>,
  timeout?: number
): { stdout: string; stderr: string; exitCode: number } {
  try {
    const output = execSync(`node "${CLI_PATH}" ${args.join(' ')}`, {
      encoding: 'utf-8',
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: env ? { ...process.env, ...env } : undefined,
      timeout: timeout ?? 30000,
    });
    return { stdout: stripAnsi(output), stderr: '', exitCode: 0 };
  } catch (error: any) {
    return {
      stdout: stripAnsi(error.stdout || ''),
      stderr: stripAnsi(error.stderr || ''),
      exitCode: error.status || 1,
    };
  }
}

export function runCliOutput(args: string[], cwd?: string): string {
  const result = runCli(args, cwd);
  return result.stdout || result.stderr;
}

export function runCliWithInput(
  args: string[],
  input: string,
  cwd?: string
): { stdout: string; stderr: string; exitCode: number } {
  try {
    const output = execSync(`node "${CLI_PATH}" ${args.join(' ')}`, {
      encoding: 'utf-8',
      cwd,
      input: input + '\n',
      stdio: ['pipe', 'pipe', 'pipe'],
      // Interactive tests pipe answers to prompts, which the CLI only shows in
      // non-agent mode, so always neutralize agent detection here.
      env: { ...process.env, ...AGENT_ENV_OVERRIDES },
    });
    return { stdout: stripAnsi(output), stderr: '', exitCode: 0 };
  } catch (error: any) {
    return {
      stdout: stripAnsi(error.stdout || ''),
      stderr: stripAnsi(error.stderr || ''),
      exitCode: error.status || 1,
    };
  }
}
