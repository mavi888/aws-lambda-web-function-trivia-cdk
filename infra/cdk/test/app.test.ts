// Runs bin/app.ts as a child process and lists the synthesized stacks.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
const cdkDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDirs: string[] = [];
// Packaged code under build/ (git-ignored) makes the missing-code error unreachable.
const hasPackagedCode = ['api', 'web'].some((name) => existsSync(join(cdkDir, 'build', name)));
afterAll(() => {
  for (const dir of outDirs) rmSync(dir, { recursive: true, force: true });
});
function runApp(extra: Record<string, string>) {
  const outdir = mkdtempSync(join(tmpdir(), 'trivia-app-'));
  outDirs.push(outdir);
  const result = spawnSync('node', ['bin/app.ts'], {
    cwd: cdkDir,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      CDK_DEFAULT_ACCOUNT: '123456789012',
      CDK_OUTDIR: outdir,
      TRIVIA_CODE_PLACEHOLDER: '1',
      ...extra,
    },
  });
  const templates = readdirSync(outdir)
    .filter((name) => name.endsWith('.template.json'))
    .map((name) => name.replace('.template.json', ''))
    .sort();
  return { ...result, templates };
}
describe('bin/app.ts', () => {
  it('synthesizes the supporting and functions stacks without replica regions', () => {
    const result = runApp({});
    expect(result.status, result.stderr).toBe(0);
    expect(result.templates).toEqual(['serverlessq', 'serverlessq-functions']);
  });
  it('adds the multi-region and replica log stacks when REPLICA_REGIONS is set', () => {
    const result = runApp({ REPLICA_REGIONS: 'us-west-2,eu-west-1' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.templates).toEqual([
      'serverlessq',
      'serverlessq-functions',
      'serverlessq-logs-eu-west-1',
      'serverlessq-logs-us-west-2',
      'serverlessq-multi',
    ]);
  });
  it('prefixes every stack with the environment name', () => {
    const result = runApp({ TRIVIA_ENV_NAME: 'demo1', REPLICA_REGIONS: 'us-west-2' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.templates).toEqual([
      'serverlessq-demo1',
      'serverlessq-demo1-functions',
      'serverlessq-demo1-logs-us-west-2',
      'serverlessq-demo1-multi',
    ]);
  });
  it('still rejects REPLICA_REGIONS that include PRIMARY_REGION', () => {
    const result = runApp({ REPLICA_REGIONS: 'us-east-1' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('REPLICA_REGIONS must not include PRIMARY_REGION');
  });
  it.skipIf(hasPackagedCode)('names scripts/package-functions.sh when code is missing and no placeholder is allowed', () => {
    const result = runApp({ TRIVIA_CODE_PLACEHOLDER: '' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('scripts/package-functions.sh');
  });
});
