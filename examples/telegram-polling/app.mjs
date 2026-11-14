const token = process.env.BOT_TOKEN;
if (!token) throw new Error('Configure BOT_TOKEN at runtime');
const endpoint = `https://api.telegram.org/bot${token}`;
let offset = 0;
let running = true;
let connected = false;
const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { running = false; controller.abort(); });

async function call(method, body) {
  const response = await fetch(`${endpoint}/${method}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'error',
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45000)]) });
  if (!response.ok) throw new Error(`Telegram returned HTTP ${response.status}`);
  const result = await response.json();
  if (!result.ok) throw new Error(`Telegram API error ${result.error_code ?? 'unknown'}`);
  return result.result;
}

while (running) {
  try {
    const updates = await call('getUpdates', { offset, timeout: 30, allowed_updates: ['message'] });
    if (!connected) console.info('Telegram API connected');
    connected = true;
    for (const update of updates) {
      const message = update.message;
      if (message && Number.isSafeInteger(message.chat?.id) && typeof message.text === 'string') {
        await call('sendMessage', { chat_id: message.chat.id, text: `Получено: ${message.text.slice(0, 3000)}` });
        console.info('Telegram reply sent');
      }
      offset = update.update_id + 1;
    }
  } catch (error) {
    if (!running) break;
    connected = false;
    const reason = /^Telegram (?:returned HTTP|API error) /.test(error?.message ?? '')
      ? error.message : error?.cause?.code ?? error?.name ?? 'unknown';
    console.error(`Telegram connection interrupted (${reason}); retrying`);
    await new Promise(resolve => setTimeout(resolve, 3000));
  }
}
