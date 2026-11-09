import { afterEach, expect, it, vi } from 'vitest';
import { childEnvironment, ProcessExecutionError, runProcess } from '../src/sandbox/process.js';

afterEach(() => vi.unstubAllEnvs());

it('distinguishes a process timeout from an actual nonzero exit', async () => {
  await expect(runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 100 }))
    .rejects.toMatchObject({ timedOut: true });
  try { await runProcess(process.execPath, ['-e', 'process.exit(7)']); }
  catch (error) { expect(error).toBeInstanceOf(ProcessExecutionError); expect(error).toMatchObject({ timedOut: false, exitCode: 7 }); return; }
  throw new Error('Expected nonzero exit');
});

it('preserves Windows system and Docker plugin paths while excluding cloud credentials', () => {
  vi.stubEnv('ProgramData', 'C:\\ProgramData');
  vi.stubEnv('ProgramFiles', 'C:\\Program Files');
  vi.stubEnv('CLOUDRU_KEY_SECRET', 'cloud-secret-sentinel');
  vi.stubEnv('GIGACHAT_CREDENTIALS', 'model-secret-sentinel');
  const environment = childEnvironment();
  expect(environment.ProgramData).toBe('C:\\ProgramData');
  expect(environment.ProgramFiles).toBe('C:\\Program Files');
  expect(environment.CLOUDRU_KEY_SECRET).toBeUndefined();
  expect(environment.GIGACHAT_CREDENTIALS).toBeUndefined();
  expect(JSON.stringify(environment)).not.toContain('secret-sentinel');
});
