import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { database, queue } from "./connections.mjs";

await database.query("CREATE TABLE IF NOT EXISTS results (id uuid PRIMARY KEY, result text NOT NULL)");
createServer(async (request, response) => {
  response.setHeader("Content-Type", "application/json");
  try {
    if (request.url === "/health") {
      await database.query("SELECT 1");
      await queue.ping();
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    if (request.method === "POST" && request.url === "/api/tasks") {
      const id = randomUUID();
      await queue.rPush("tasks", JSON.stringify({ id, text: "frontend → API → queue → worker → PostgreSQL" }));
      response.statusCode = 202;
      response.end(JSON.stringify({ id }));
      return;
    }
    const match = /^\/api\/tasks\/([a-f0-9-]{36})$/.exec(request.url ?? "");
    if (request.method === "GET" && match) {
      const { rows } = await database.query("SELECT result FROM results WHERE id = $1", [match[1]]);
      response.end(JSON.stringify(rows[0] ? { status: "completed", result: rows[0].result } : { status: "pending" }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "Not found" }));
  } catch {
    response.statusCode = 503;
    response.end(JSON.stringify({ error: "Service temporarily unavailable" }));
  }
}).listen(Number(process.env.PORT ?? 3000), "0.0.0.0");
