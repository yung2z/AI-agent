import { createServer } from "node:http";

const html = `<!doctype html><html lang="ru"><meta charset="utf-8"><title>Microservices check</title>
<body style="font:18px system-ui;max-width:800px;margin:60px auto;padding:20px;background:#15171b;color:#eee">
<h1>Пять сервисов работают вместе</h1><p>Frontend → API → очередь → worker → PostgreSQL</p>
<button id="run" style="padding:12px 20px">Проверить всю цепочку</button><pre id="result"></pre>
<script>
document.getElementById('run').onclick = async () => {
  const output = document.getElementById('result');
  try {
    output.textContent = 'Обрабатываем задание…';
    const task = await fetch('/api/tasks', {method:'POST'}).then(r=>r.json());
    for(let attempt=0;attempt<30;attempt++) {
      const state = await fetch('/api/tasks/'+task.id).then(r=>r.json());
      if(state.status==='completed') {output.textContent=state.result;return;}
      await new Promise(resolve=>setTimeout(resolve,500));
    }
    output.textContent='Время ожидания истекло';
  } catch {output.textContent='Ошибка проверки';}
};
</script></body></html>`;

createServer(async (request, response) => {
  if (!request.url?.startsWith("/api/") && request.url !== "/health") {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(html);
    return;
  }
  try {
    const upstream = await fetch(new URL(request.url, process.env.API_URL), { method: request.method, signal: AbortSignal.timeout(5000) });
    response.statusCode = upstream.status;
    response.setHeader("Content-Type", "application/json");
    response.end(await upstream.text());
  } catch { response.statusCode = 503; response.end('{"error":"API unavailable"}'); }
}).listen(Number(process.env.PORT ?? 8080), "0.0.0.0");
