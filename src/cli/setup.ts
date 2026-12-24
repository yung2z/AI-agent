import { existsSync } from "node:fs";
import { config } from "dotenv";
import { loadLlmConfig } from "../config.js";
import { loadCloudruConfig } from "../cloudru/config.js";
import { deploymentExecutor } from "../deploy/executor.js";

export function checkSetup(): boolean {
  const issues: string[] = [];
  const loaded = config({ quiet: true });
  if (loaded.error && existsSync(".env")) issues.push("Не удалось прочитать .env. Проверьте доступ к файлу.");

  const missing = (keys: string[]) => keys.filter(key => !process.env[key]?.trim());
  const check = (required: string[], invalid: string, validate: () => unknown) => {
    const absent = missing(required);
    if (absent.length) issues.push("Заполните " + absent.join(", ") + ".");
    else {
      try { validate(); }
      catch { issues.push(invalid); }
    }
  };

  const provider = process.env.LLM_PROVIDER ?? "cloudru";
  if (provider === "gigachat") {
    check(["GIGACHAT_CREDENTIALS"],
      "Проверьте настройки GigaChat, включая адрес API, область доступа и проверку TLS.", loadLlmConfig);
  } else if (provider === "cloudru") {
    check(["LLM_API_KEY", "LLM_MODEL", "DEPLOY_POLICY_FILE"],
      "Проверьте настройки Foundation Models, адрес API и проверку TLS.", loadLlmConfig);
  } else issues.push("Выберите LLM_PROVIDER=gigachat или LLM_PROVIDER=cloudru.");

  try {
    if (deploymentExecutor() === "cloudru") {
      check(["CLOUDRU_KEY_ID", "CLOUDRU_KEY_SECRET", "CLOUDRU_PROJECT_ID", "CLOUDRU_REGISTRY"],
        "Проверьте UUID проекта, домен реестра без https:// и настройки TLS.", loadCloudruConfig);
    }
  } catch {
    issues.push("Выберите DEPLOY_AGENT_EXECUTOR=local для проверки на компьютере или cloudru для публикации.");
  }

  if (!issues.length) return true;
  console.error("\nНужно настроить агент для нового деплоя.");
  if (!existsSync(".env")) {
    console.error("Создайте .env из .env.example. PowerShell: Copy-Item .env.example .env");
    console.error("Linux и macOS: cp .env.example .env");
    if (!process.env.LLM_PROVIDER) console.error("В шаблоне выбран GigaChat. Для него заполните GIGACHAT_CREDENTIALS.");
    if (!process.env.DEPLOY_AGENT_EXECUTOR) console.error("Для локального запуска установите DEPLOY_AGENT_EXECUTOR=local.");
  }
  for (const issue of issues) console.error("• " + issue);
  console.error("Инструкция: README.md → Быстрый старт. После настройки перезапустите CLI.\n");
  return false;
}
