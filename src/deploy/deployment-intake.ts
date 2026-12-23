import { END, START, StateGraph, StateSchema } from "@langchain/langgraph";
import { z } from "zod";
import { validateDeploymentSource } from "../security/task-scope.js";
import { maintenanceReference } from "./maintenance-request.js";

export function parseDeploymentRequest(input: string): { source?: string; issue?: string } {
  const value = input.trim();
  if (!validateDeploymentSource(value)) return { source: value };
  const urls = [...new Set(value.match(/https?:\/\/[^\s<>"'«»]+/gi) ?? [])]
    .map(url => url.replace(/[.,!?;)]+$/, ""));
  if (urls.length > 1) return { issue: "Вижу несколько ссылок. Какой один репозиторий разворачиваем сейчас? Пришлите его ссылку отдельно." };
  if (urls.length === 1 && !validateDeploymentSource(urls[0]!)) return { source: urls[0]! };
  return { issue: urls.length ? "Нужна ссылка на корень GitHub-репозитория: https://github.com/owner/repo. Пожелания сохранены." : "Пришлите ссылку на GitHub-репозиторий или путь к папке. Пожелания сохранены." };
}

/** Intake retains the original brief while asking only for a missing/invalid source. */
export async function collectDeploymentRequest(initial: string, ask: (message: string) => Promise<string | undefined>) {
  const State = new StateSchema({ messages: z.array(z.string()), source: z.string().nullable().default(null),
    issue: z.string().nullable().default(null), cancelled: z.boolean().default(false) });
  const graph = new StateGraph(State)
    .addNode("identify_source", state => {
      const parsed = parseDeploymentRequest(state.messages.at(-1) ?? "");
      return { source: parsed.source ?? null, issue: parsed.issue ?? null };
    })
    .addNode("clarify_source", async state => {
      const reply = await ask(state.issue!);
      return reply === undefined ? { cancelled: true } : { messages: [...state.messages, reply] };
    })
    .addEdge(START, "identify_source")
    .addConditionalEdges("identify_source", state => state.source ? END : "clarify_source")
    .addConditionalEdges("clarify_source", state => state.cancelled ? END : "identify_source").compile();
  const result = await graph.invoke({ messages: [initial] }, { recursionLimit: 100 });
  return result.source ? { source: result.source, request: result.messages.join("\n").slice(0, 4000) } : undefined;
}

export function interactiveAction(value: string): "projects" | "update" | "deploy" {
  if (/(?:план|варианты)\s+(?:деплоя|размещения|публикации|развёртывания)/iu.test(value) && parseDeploymentRequest(value).source) return "deploy";
  if (/^(?:проекты|приложения|список|мои проекты|что запущено|deployments|projects)$/i.test(value.trim()) ||
    /(?:покажи|показать|список|удали|удалить|удаление|состояние|информация).*(?:проект|приложен|депло|https?:\/\/)|(?:какие|что).*(?:запущен|работают|крутятся)/i.test(value)) return "projects";
  return maintenanceReference(value) ? "update" : "deploy";
}
