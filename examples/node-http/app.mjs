import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

export function handler(_request, response) {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ ok: true, service: 'deploy-agent-example' }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createServer(handler).listen(Number(process.env.PORT ?? 8080), '0.0.0.0');
}
