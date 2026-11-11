import { parse, quote } from "shell-quote";
import type { ComposeServicePlan } from "./compose-plan.js";

/** Startup preparation runs in the workload container and preserves the image's original argv. */
export function componentCommand(service: ComposeServicePlan): { command?: string[]; entrypoint?: string[] } {
  if (!service.initialization?.length) return {};
  const argumentsOf = (value: string | string[]) => {
    const result = typeof value === "string" ? parse(value, {}) : value;
    if (result.some(part => typeof part !== "string")) throw new Error("Команду с операторами оболочки задайте списком аргументов.");
    return result as string[];
  };
  const command = service.command === undefined && service.entrypoint === undefined ? service.imageCommand : [
    ...(service.entrypoint !== undefined ? argumentsOf(service.entrypoint) : service.imageEntrypoint ?? []),
    ...(service.command === undefined ? [] : argumentsOf(service.command))];
  if (!command?.length) throw new Error("Для подготовки компонента не сохранена команда образа.");
  return { entrypoint: ["/bin/sh", "-c"], command: [quote(service.initialization) + ' && exec "$@"', "deploy-agent-start", ...command] };
}
