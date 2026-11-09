import { database, queue } from "./connections.mjs";

while (true) {
  const message = await queue.blMove("tasks", "processing", "LEFT", "RIGHT", 0);
  if (!message) continue;
  const task = JSON.parse(message);
  await database.query("INSERT INTO results (id, result) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [task.id, task.text]);
  await queue.lRem("processing", 1, message);
}
