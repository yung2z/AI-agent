import { text, isCancel } from "@clack/prompts";
import { stdin, stderr } from "node:process";
import { styleText } from "node:util";
import { validateDeploymentSource } from "../security/task-scope.js";
import { maintenanceReference } from "../deploy/maintenance-request.js";

export const PROJECT_PLACEHOLDER = "Вставьте ссылку на GitHub репозиторий или путь к папке";

export function hint(message: string, stream: NodeJS.WriteStream = stderr): string {
  return styleText("gray", message, { stream });
}

export function normalizeProject(value: string): string {
  return value.trim().replace(/^"(.*)"$/, "$1");
}

export function validateProject(value: string | undefined): string | undefined {
  const project = normalizeProject(value ?? "");
  if (!project) return "Укажите проект или введите q для выхода.";
  if (project.toLowerCase() === "q") return undefined;
  return validateDeploymentSource(project);
}

// Все интерактивные команды используют одно поле; placeholder не является значением.
export async function promptProject(maintenance = false): Promise<string | undefined> {
  if (!stdin.isTTY || !stderr.isTTY) {
    throw new Error("Для ввода проекта нужен интерактивный терминал. Передайте путь аргументом: inspect <путь> или plan <путь>.");
  }
  const answer = await text({
    message: maintenance ? "Проект или обновление приложения" : "Проект",
    placeholder: maintenance ? "GitHub-ссылка или обнови https://адрес-приложения" : PROJECT_PLACEHOLDER,
    validate: (value) => maintenance && maintenanceReference(value ?? "") ? undefined : validateProject(value),
    input: stdin,
    output: stderr,
  });
  if (isCancel(answer)) return undefined;
  const project = normalizeProject(answer);
  return project.toLowerCase() === "q" ? undefined : project;
}

export async function promptDeploymentRequest(message = "Что хотим задеплоить и как? Жду ссылку на GitHub и ваши пожелания."): Promise<string | undefined> {
  const answer = await text({ message,
    placeholder: "Хочу на S3 https://github.com/mdn/todo-react, до 100 ₽ на месяц · проекты — список",
    output: stderr, input: stdin,
    validate: value => !value?.trim() ? "Опишите задачу, пришлите ссылку или введите «проекты»." : value.length > 4000 ? "Сократите сообщение до 4000 символов." : undefined });
  if (isCancel(answer) || answer.trim().toLowerCase() === "q") return undefined;
  return answer.trim();
}
