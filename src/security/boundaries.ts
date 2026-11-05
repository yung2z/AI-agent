import { SafeModelError } from "../domain/errors.js";

export const MAX_MODEL_INPUT_BYTES = 32_768;
export const MAX_MODEL_OUTPUT_BYTES = 65_536;
export const MAX_API_RESPONSE_BYTES = 1_048_576;
const UNSAFE_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

export function hasUnsafeControls(text: string): boolean { return UNSAFE_CONTROLS.test(text); }

export function assertSecureTransportEnvironment(): void {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new Error("Отключение проверки TLS через NODE_TLS_REJECT_UNAUTHORIZED запрещено.");
  }
}

export function assertSafeModelOutput(value: unknown, sensitiveValues: string[] = []): void {
  let serialized: string;
  try { serialized = JSON.stringify(value); }
  catch { throw new SafeModelError("Планировщик вернул недопустимый ответ."); }
  if (!serialized || Buffer.byteLength(serialized) > MAX_MODEL_OUTPUT_BYTES) {
    throw new SafeModelError("Ответ планировщика превышает допустимый размер.");
  }
  const secrets = Object.entries(process.env)
    .filter(([key, secret]) => /(?:KEY|SECRET|TOKEN|CREDENTIAL|PASSWORD)/i.test(key) && secret && secret.length >= 8)
    .map(([, secret]) => secret!).concat(sensitiveValues.filter((value) => value.length >= 8));
  let count = 0;
  function visit(item: unknown, depth: number): void {
    if (++count > 2000 || depth > 12) throw new SafeModelError("Ответ планировщика слишком сложен.");
    if (typeof item === "string") {
      if (hasUnsafeControls(item) || secrets.some((secret) => item.includes(secret))) {
        throw new SafeModelError("Ответ планировщика заблокирован: управляющие символы или секретные данные.");
      }
    } else if (item && typeof item === "object") {
      for (const [key, child] of Object.entries(item)) { visit(key, depth + 1); visit(child, depth + 1); }
    }
  }
  visit(value, 0);
}

export async function readLimitedBody(response: Response): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared && Number(declared) > MAX_API_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new Error("API response too large");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty API response");
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_API_RESPONSE_BYTES) throw new Error("API response too large");
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
