import { config } from "dotenv";
import { z } from "zod";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { safeRelativePath } from "../sandbox/archive.js";
import {
  S3Client, CreateBucketCommand, PutObjectCommand, GetBucketTaggingCommand, PutBucketTaggingCommand, PutBucketPolicyCommand,
  PutBucketWebsiteCommand, DeleteObjectsCommand, ListObjectsV2Command, DeleteBucketCommand,
  type StorageClass,
} from "@aws-sdk/client-s3";
import { loadCloudruConfig } from "./config.js";
import { staticContentType, type StaticFile } from "../deploy/static-artifacts.js";

export function loadObjectStorageConfig() {
  config({ quiet: true });
  const cloud = loadCloudruConfig();
  const tenantId = z.string().regex(/^[a-zA-Z0-9-]{1,128}$/).safeParse(process.env.CLOUDRU_S3_TENANT_ID);
  if (!tenantId.success) throw new Error("Для S3 задайте CLOUDRU_S3_TENANT_ID из Object Storage → Параметры работы с API в .env.");
  const storageClass = z.enum(["STANDARD", "SINGLE"]).parse(process.env.CLOUDRU_S3_STORAGE_CLASS ?? "SINGLE");
  return { projectId: cloud.projectId, tenantId: tenantId.data, keyId: cloud.keyId, keySecret: cloud.keySecret, storageClass };
}
export type ObjectStorageConfig = ReturnType<typeof loadObjectStorageConfig>;

export class ObjectStorage {
  private readonly client: S3Client;
  constructor(readonly config: ObjectStorageConfig, client?: S3Client) {
    this.client = client ?? new S3Client({
      endpoint: "https://s3.cloud.ru", region: "ru-central-1", forcePathStyle: false,
      credentials: { accessKeyId: `${config.tenantId}:${config.keyId}`, secretAccessKey: config.keySecret },
      maxAttempts: 2, requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
    });
  }
  bucket(id: string): string { return `agent-${z.uuid().parse(id)}`; }
  url(id: string): string { return `https://${this.bucket(id)}.s3-website.cloud.ru`; }
  async create(id: string, signal: AbortSignal): Promise<void> {
    const Bucket = this.bucket(id);
    await this.client.send(new CreateBucketCommand({ Bucket }), { abortSignal: signal });
    await this.client.send(new PutBucketTaggingCommand({ Bucket, Tagging: { TagSet: [
      { Key: "deployment-id", Value: id }, { Key: "project-id", Value: this.config.projectId },
    ] } }), { abortSignal: signal });
  }
  async assertOwned(id: string, signal: AbortSignal): Promise<void> {
    const result = await this.client.send(new GetBucketTaggingCommand({ Bucket: this.bucket(id) }), { abortSignal: signal });
    const tags = Object.fromEntries((result.TagSet ?? []).map(tag => [tag.Key, tag.Value]));
    if (tags["deployment-id"] !== id || tags["project-id"] !== this.config.projectId) throw new Error("Бакет не принадлежит этому приложению и проекту.");
  }
  async publish(id: string, files: StaticFile[], signal: AbortSignal, progress: (message: string) => void): Promise<void> {
    await this.assertOwned(id, signal);
    const Bucket = this.bucket(id);
    for (const [index, file] of files.entries()) {
      if (index % 20 === 0) progress(`Загружаем файлы сайта · ${index + 1}/${files.length}`);
      const body = await readFile(file.filename);
      if (createHash("sha256").update(body).digest("hex") !== file.sha256) throw new Error("Файл бандла изменился после проверки.");
      await this.client.send(new PutObjectCommand({
        Bucket, Key: file.key, Body: body, StorageClass: this.config.storageClass as StorageClass,
        ContentType: staticContentType(file.key), CacheControl: file.key.endsWith(".html") ? "no-cache" : "public, max-age=300",
      }), { abortSignal: signal });
    }
    await this.client.send(new PutBucketWebsiteCommand({ Bucket, WebsiteConfiguration: {
      IndexDocument: { Suffix: "index.html" }, ErrorDocument: { Key: "index.html" },
    } }), { abortSignal: signal });
    await this.client.send(new PutBucketPolicyCommand({ Bucket, Policy: JSON.stringify({ Version: "2012-10-17", Statement: [
      { Effect: "Allow", Principal: "*", Action: ["s3:GetObject"], Resource: [`arn:aws:s3:::${Bucket}/*`] },
    ] }) }), { abortSignal: signal });
  }
  async deleteKeys(id: string, keys: string[], signal: AbortSignal): Promise<void> {
    await this.assertOwned(id, signal);
    for (const key of keys) safeRelativePath(key);
    for (let offset = 0; offset < keys.length; offset += 1000) {
      const result = await this.client.send(new DeleteObjectsCommand({ Bucket: this.bucket(id),
        Delete: { Objects: keys.slice(offset, offset + 1000).map(Key => ({ Key })) },
      }), { abortSignal: signal });
      if (result.Errors?.length) throw new Error("Не удалось удалить устаревшие файлы сайта.");
    }
  }
  async remove(id: string, signal: AbortSignal): Promise<void> {
    try { await this.assertOwned(id, signal); }
    catch (error) {
      const response = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (response.name === "NoSuchBucket" || response.$metadata?.httpStatusCode === 404) return;
      throw error;
    }
    const Bucket = this.bucket(id);
    for (;;) {
      const page = await this.client.send(new ListObjectsV2Command({ Bucket, MaxKeys: 1000 }), { abortSignal: signal });
      if (!page.Contents?.length) break;
      const result = await this.client.send(new DeleteObjectsCommand({
        Bucket, Delete: { Objects: page.Contents.map(item => ({ Key: item.Key! })) },
      }), { abortSignal: signal });
      if (result.Errors?.length) throw new Error("Не все объекты тестового сайта удалены. Повторите очистку.");
    }
    await this.client.send(new DeleteBucketCommand({ Bucket }), { abortSignal: signal });
  }
  close(): void { this.client.destroy(); }
}
