import { statSync } from "node:fs";

export const DEPLOYMENT_SCOPE_MESSAGE = "Я помогаю развернуть существующее приложение. Укажите ссылку https://github.com/owner/repo или существующую папку проекта.";

/** This CLI accepts deployment sources, not free-form instructions to an LLM. */
export function validateDeploymentSource(value: string): string | undefined {
  if (!value || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) return DEPLOYMENT_SCOPE_MESSAGE;
  if (/^(?:https?:\/\/|git@)/i.test(value)) {
    return /^https:\/\/github\.com\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/?$/.test(value)
      ? undefined : DEPLOYMENT_SCOPE_MESSAGE;
  }
  try { if (statSync(value).isDirectory()) return undefined; } catch { /* Input is not a project directory. */ }
  return DEPLOYMENT_SCOPE_MESSAGE;
}
