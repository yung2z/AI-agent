import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export function handler(secret) {
  return async (request, response) => {
    if (request.method === 'GET' && ['/', '/health'].includes(request.url)) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    if (request.method !== 'POST' || request.url !== '/telegram/webhook') {
      response.writeHead(404).end();
      return;
    }
    const incoming = Buffer.from(String(request.headers['x-telegram-bot-api-secret-token'] ?? ''));
    const expected = Buffer.from(secret);
    if (!expected.length || incoming.length !== expected.length || !timingSafeEqual(incoming, expected)) {
      response.writeHead(403).end();
      return;
    }
    let body = '';
    try {
      for await (const chunk of request) {
        body += chunk;
        if (Buffer.byteLength(body) > 65536) { response.writeHead(413).end(); return; }
      }
      const update = JSON.parse(body);
      const message = update.message;
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(message && Number.isSafeInteger(message.chat?.id) && typeof message.text === 'string'
        ? { method: 'sendMessage', chat_id: message.chat.id, text: `Получено: ${message.text.slice(0, 3000)}` }
        : { ok: true }));
    } catch { response.writeHead(400).end(); }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.BOT_TOKEN || !process.env.TELEGRAM_WEBHOOK_SECRET) throw new Error('Configure bot runtime variables');
  createServer(handler(process.env.TELEGRAM_WEBHOOK_SECRET)).listen(Number(process.env.PORT ?? 8080), '0.0.0.0');
}
