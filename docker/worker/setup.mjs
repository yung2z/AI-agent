import { createHash } from 'node:crypto';
import { writeFile, mkdir } from 'node:fs/promises';
import { rootCertificates } from 'node:tls';

const assets = [
  ['https://github.com/railwayapp/railpack/releases/download/v0.43.0/railpack-v0.43.0-x86_64-unknown-linux-musl.tar.gz', '248a8f60f36854aabed6124113631078a802de3461660855fc4de9c26065c1fb', '/tmp/railpack.tar.gz'],
  ['https://github.com/jdx/mise/releases/download/v2026.10.14/mise-v2026.10.14-linux-x64', '50be7185bcf75929f01cc5630276bcb43ca367f7c5b176e2580903d28c611dc4', '/usr/local/bin/mise'],
];
for (const [url, expected, target] of assets) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error('Tool download failed');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('Tool checksum mismatch');
  await writeFile(target, bytes);
}
await mkdir('/etc/ssl/certs', { recursive: true });
await writeFile('/etc/ssl/certs/ca-certificates.crt', rootCertificates.join('\n'));
