import { createServer } from 'node:http';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handler } from './app.mjs';

test('HTTP health endpoint responds with JSON', async () => {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, true);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
