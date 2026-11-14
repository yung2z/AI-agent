import { createServer } from 'node:http';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handler } from './app.mjs';

test('health and authenticated webhook work, forged requests are refused', async () => {
  const server = createServer(handler('fixture-webhook-secret'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(url + '/health')).status, 200);
    assert.equal((await fetch(url + '/telegram/webhook', { method: 'POST', body: '{}' })).status, 403);
    const response = await fetch(url + '/telegram/webhook', { method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': 'fixture-webhook-secret' },
      body: JSON.stringify({ message: { chat: { id: 42 }, text: 'Проверка' } }) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { method: 'sendMessage', chat_id: 42, text: 'Получено: Проверка' });
  } finally { await new Promise(resolve => server.close(resolve)); }
});
