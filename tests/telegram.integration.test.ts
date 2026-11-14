import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { runProcess } from "../src/sandbox/process.js";
import { cleanupLocalCompose } from "../src/deploy/compose-local.js";

it.skipIf(process.env.RUN_TELEGRAM_TESTS !== "1")("builds and runs the polling example through CLI with a mocked controller identity", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-telegram-test-"));
  const root = process.cwd();
  const token = "123456:abcdefghijklmnopqrstuv";
  const settings = path.join(directory, "settings.json");
  const preload = path.join(directory, "telegram-fixture.mjs");
  const stderrFile = path.join(directory, "stderr.log");
  let jobId: string | undefined;
  try {
    await writeFile(settings, JSON.stringify({ bot: { mode: "polling" }, env: { BOT_TOKEN: token } }), { mode: 0o600 });
    // The application remains in real Docker. Only the controller's BotFather validation is mocked.
    await writeFile(preload, `const original = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = String(input);
  if (url === 'https://api.telegram.org/bot${token}/getMe') return Response.json({ok:true,result:{id:123456,is_bot:true,username:'fixture_bot'}});
  if (url === 'https://api.telegram.org/bot${token}/deleteWebhook') return Response.json({ok:true,result:true});
  return original(input, options);
};`);
    const output = await runProcess(process.execPath, ["--import", "tsx", "--import", pathToFileURL(preload).href,
      path.join(root, "src", "main.ts"),
      "deploy", path.join(root, "examples", "telegram-polling"), "--target", "local-http", "--settings-file", settings,
      "--yes", "--no-llm", "--json"], { cwd: root, timeoutMs: 20 * 60000, stderrFile, label: "Запуск polling-бота через CLI" });
    const result = JSON.parse(output) as { jobId: string; url: string; botUrl: string };
    jobId = result.jobId;
    expect(result.botUrl).toBe("https://t.me/fixture_bot");
    expect((await fetch(result.url + "/health")).status).toBe(200);
    const publicJob = await readFile(path.join(root, ".deploy-agent", "jobs", jobId, "job.json"), "utf8");
    expect(publicJob).not.toContain(token);
    const config = await runProcess("docker", ["image", "inspect", "--format", "{{json .Config.Env}}", `deploy-agent-local:${jobId}`]);
    expect(config).not.toContain(token);
  } catch (error) {
    const logs = await readFile(stderrFile, "utf8").catch(() => "");
    if (!jobId) jobId = /Задание ([a-f0-9-]{36})/.exec(logs)?.[1];
    console.error(logs.slice(-6000).split(token).join("[REDACTED]"));
    throw error;
  } finally {
    if (jobId) {
      const job = JSON.parse(await readFile(path.join(root, ".deploy-agent", "jobs", jobId, "job.json"), "utf8"));
      if (job.deploymentTarget === "local-compose") await cleanupLocalCompose(jobId, true);
    }
    if (path.dirname(directory) !== path.resolve(os.tmpdir()) || !path.basename(directory).startsWith("agent-telegram-test-")) throw new Error("Unsafe test cleanup");
    await rm(directory, { recursive: true, force: true });
  }
}, 25 * 60000);
