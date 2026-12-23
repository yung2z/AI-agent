import { readFileSync } from "node:fs";
import { Command } from "commander";
import { runInteractive } from "./interactive.js";
import { hint } from "./ui/project-prompt.js";
import { registerWatchCommands } from "./cli/watch.js";
import { registerCiCommands } from "./cli/ci.js";
import { registerUpdateCommands } from "./cli/updates.js";
import { registerHistoryCommands } from "./cli/history.js";
import { registerAnalysisCommands } from "./cli/analysis.js";
import { registerDeployCommands } from "./cli/deploy.js";
import { registerProjectCommands } from "./cli/projects.js";
import { registerDiagnosticCommands } from "./cli/diagnostics.js";
import { registerInfrastructureCommands } from "./cli/infrastructure.js";

export function createProgram(): Command {
  const metadata = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };

  const program = new Command()
    .name("deploy-agent")
    .description("AI Deployment Agent: сборка проекта через Railpack, деплой в Cloud.ru")
    .version(metadata.version);

  program.configureHelp({ styleDescriptionText: (message) => hint(message, process.stdout) });
  program.action(runInteractive);
  registerWatchCommands(program);
  registerCiCommands(program);
  registerUpdateCommands(program);
  registerHistoryCommands(program);
  registerAnalysisCommands(program);
  registerDeployCommands(program);
  registerProjectCommands(program);
  registerDiagnosticCommands(program);
  registerInfrastructureCommands(program);

  return program;
}
