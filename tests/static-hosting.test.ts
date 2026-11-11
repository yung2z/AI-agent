import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { S3Client } from "@aws-sdk/client-s3";
import { ObjectStorage } from "../src/cloudru/object-storage.js";
import { staticContentType, staticFiles } from "../src/deploy/static-artifacts.js";
import { estimateStaticSite } from "../src/deploy/static-cost.js";
import { INFRASTRUCTURE_PRICE_SOURCES, parseInfrastructureTariff } from "../src/cloudru/infrastructure-pricing.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-static-test-"));
  directories.push(directory);
  await writeFile(path.join(directory, "index.html"), "<h1>Site</h1>");
  await writeFile(path.join(directory, "app.js"), "console.log('site')");
  return directory;
}

const id = randomUUID();
const projectId = randomUUID();
function storage(send: ReturnType<typeof vi.fn>) {
  return new ObjectStorage({ projectId, tenantId: "tenant", keyId: "id", keySecret: "secret", storageClass: "SINGLE" },
    { send, destroy: vi.fn() } as unknown as S3Client);
}

it("publishes hashed assets before index and uses the configured storage class", async () => {
  const files = await staticFiles(await fixture());
  expect(files.map(file => file.key)).toEqual(["app.js", "index.html"]);
  const send = vi.fn().mockResolvedValue({ TagSet: [{ Key: "deployment-id", Value: id }, { Key: "project-id", Value: projectId }] });
  await storage(send).publish(id, files, AbortSignal.timeout(1000), () => {});
  const uploads = send.mock.calls.map(([command]) => command).filter(command => command.constructor.name === "PutObjectCommand");
  expect(uploads.map(command => command.input.Key)).toEqual(["app.js", "index.html"]);
  expect(uploads.every(command => command.input.StorageClass === "SINGLE")).toBe(true);
  expect(uploads[0].input.ContentType).toBe("text/javascript; charset=utf-8");
  expect(staticContentType("module.wasm")).toBe("application/wasm");
});

it.each([".env.production", "private.pem", "app.js.map"])("rejects a sensitive output file %s", async name => {
  const directory = await fixture();
  await writeFile(path.join(directory, name), "private");
  await expect(staticFiles(directory)).rejects.toThrow(/чувствительный/);
});

it("refuses mutation of an unowned bucket", async () => {
  const send = vi.fn().mockResolvedValue({ TagSet: [] });
  await expect(storage(send).publish(id, await staticFiles(await fixture()), AbortSignal.timeout(1000), () => {})).rejects.toThrow(/не принадлежит/);
  await expect(storage(send).remove(id, AbortSignal.timeout(1000))).rejects.toThrow(/не принадлежит/);
  expect(send.mock.calls.every(([command]) => command.constructor.name === "GetBucketTaggingCommand")).toBe(true);
});

it("rejects a changed artifact before upload", async () => {
  const directory = await fixture();
  const files = await staticFiles(directory);
  await writeFile(files[0]!.filename, "changed");
  const send = vi.fn().mockResolvedValue({ TagSet: [{ Key: "deployment-id", Value: id }, { Key: "project-id", Value: projectId }] });
  await expect(storage(send).publish(id, files, AbortSignal.timeout(1000), () => {})).rejects.toThrow(/изменился/);
  expect(send).toHaveBeenCalledTimes(1);
  expect(files[0]!.sha256).toBe(createHash("sha256").update("console.log('site')").digest("hex"));
});

it("charges fractional traffic and reserves two versions using verified tariff units", () => {
  const names = [
    ["Объектное хранилище S3 Однозонное", "ГБ"],
    ["Объектное хранилище Исходящий трафик от 10000 ГБ", "ГБ"],
    ["Объектное хранилище S3 Однозонное Операции GET", "тыс. шт"],
    ["Объектное хранилище S3 Однозонное Операции PUT", "тыс. шт"],
  ];
  const rows = names.map(([name, unit], index) => `<script>self.__next_f.push([1,${JSON.stringify('data:' + JSON.stringify({
    "0": `${index + 1}.`, "1": name, "2": unit, "3": "месяц", "4": "1,22", "5": "1", "6": "0,22", id: String(index),
  }))}])</script>`).join("");
  const tariff = parseInfrastructureTariff("Версия 260101 Вступление в силу: 1 января 2026 г. Цена с НДС" + rows,
    INFRASTRUCTURE_PRICE_SOURCES.objectStorage, new Date().toISOString());
  const quote = estimateStaticSite(tariff, 1024 ** 3, 100, 0.1, 1000);
  expect(quote.previousBytes).toBe(1024 ** 3);
  expect(quote.monthly.map(line => line.kopecks)).toEqual([244, 13, 122]);
  expect(quote.uploadKopecks).toBe(14);
  const period = estimateStaticSite(tariff, 1024 ** 3, 100, 0.1, 1000, "SINGLE", undefined, 17 * 24);
  expect(period.periodHours).toBe(408);
  expect(period.periodKopecks).toBeLessThan(period.monthlyKopecks);
  expect(period.uploadKopecks).toBe(quote.uploadKopecks);
  expect(() => estimateStaticSite({ ...tariff, rates: tariff.rates.slice(1) }, 1, 1, 1, 1)).toThrow(/тариф/);
});
