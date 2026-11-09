import { mkdir, readFile, writeFile, symlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';

const stage = process.argv[2];
async function command(executable, args, outputFile) {
  const data = await new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd: '/work/app', shell: false,
      env: { ...process.env, CI: '1', NODE_ENV: 'development', NODE_OPTIONS: '',
        npm_config_ignore_scripts: 'true', npm_config_registry: 'https://registry.npmjs.org/' },
      stdio: ['ignore', 'pipe', 'pipe'] });
    let size = 0; const chunks = [], diagnosticChunks = [];
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) child.kill('SIGKILL');
      else { diagnosticChunks.push(chunk); if (stream === child.stdout) chunks.push(chunk); }
    });
    child.on('error', reject);
    child.on('exit', async (code) => {
      if (code === 0 && size <= 2 * 1024 * 1024) resolve(Buffer.concat(chunks));
      else {
        if (stage === 'analyze') await writeFile('/work/analysis-error.log', Buffer.concat(diagnosticChunks)).catch(() => {});
        reject(new Error('Stage failed'));
      }
    });
  });
  if (outputFile) await writeFile(outputFile, data);
}
try {
  if (stage === 'wait') {
    await mkdir('/work/app', { recursive: true }); await mkdir('/work/home', { recursive: true });
    setInterval(() => {}, 60_000);
  } else if (stage === 'analyze') {
    await mkdir('/tmp/railpack/mise', { recursive: true });
    await symlink('/usr/local/bin/mise', '/tmp/railpack/mise/mise-2026.10.14');
    await command('railpack', ['info', '--format', 'json', '/work/app'], '/work/analysis.json');
  } else if (stage === 'dependencies') {
    await command('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund']);
  } else if (stage === 'build-test') {
    const { scripts = {} } = JSON.parse(await readFile('/work/app/package.json', 'utf8'));
    if (scripts.build) await command('npm', ['--ignore-scripts', 'run', 'build']);
    if (scripts.test) await command('npm', ['--ignore-scripts', 'test']);
    await writeFile('/work/result.json', JSON.stringify({ tests: scripts.test ? 'passed' : 'not-provided' }));
  } else throw new Error('Unknown stage');
} catch { console.error('Sandbox stage failed; raw untrusted logs withheld.'); process.exitCode = 1; }
