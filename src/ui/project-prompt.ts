import { text, isCancel } from "@clack/prompts";
import { stdin, stderr } from "node:process";
import { styleText } from "node:util";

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
  if (/^(?:https?:\/\/|git@)/i.test(project)) {
    if (!/^https:\/\/github\.com\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/?$/.test(project)) return "Нужна публичная ссылка https://github.com/owner/repo или локальная папка.";
  }
  return undefined;
}

// Все интерактивные команды используют одно поле; placeholder не является значением.
export async function promptProject(): Promise<string | undefined> {
  if (!stdin.isTTY || !stderr.isTTY) {
    throw new Error("Для ввода проекта нужен интерактивный терминал. Передайте путь аргументом: inspect <путь> или plan <путь>.");
  }
  const answer = await text({
    message: "Проект",
    placeholder: PROJECT_PLACEHOLDER,
    validate: validateProject,
    input: stdin,
    output: stderr,
  });
  if (isCancel(answer)) return undefined;
  const project = normalizeProject(answer);
  return project.toLowerCase() === "q" ? undefined : project;
}
