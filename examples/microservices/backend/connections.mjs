import pg from "pg";
import { createClient } from "redis";

export const database = new pg.Pool({ connectionString: process.env.DATABASE_URL });
export const queue = createClient({ url: process.env.REDIS_URL });
queue.on("error", () => console.error("Queue connection unavailable"));
await queue.connect();
await database.query("SELECT 1");
