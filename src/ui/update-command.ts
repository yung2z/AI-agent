import { loadDeploymentSpec, resolveDeployment } from "../deploy/deployment-spec.js";
import { runDeploymentCommand, type DeployCommandOptions } from "./deploy-command.js";
import { loadComposeSnapshot } from "../deploy/compose-snapshot.js";
import { updateComposeApplication } from "../deploy/compose-update.js";
import { composeCallbacks } from "./compose-dialog.js";
import { confirm, isCancel } from "@clack/prompts";
import { resolveDeploymentBudget } from "./conversation.js";
import { cloudFunds } from "./cloud-funds.js";

export async function runUpdateCommand(reference: string, options: DeployCommandOptions = {}): Promise<void> {
  const previous = await resolveDeployment(reference);
  const compose = await loadComposeSnapshot(previous.directory);
  if (compose) {
    const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
    const spending = await resolveDeploymentBudget({ ...options, buildOnly: true }, interactive, previous.job.budget);
    const checkFunds = compose.target === "managed-kubernetes"
      ? await cloudFunds(options.availableRub) : undefined;
    const result = await updateComposeApplication(previous, compose, {
      ...composeCallbacks({ ...options, buildOnly: true }, interactive, true, checkFunds),
      ...(options.service ? { service: options.service } : {}),
      ...(options.port ? { port: Number(options.port) } : {}),
      ...(options.runtimeEnvFile ? { runtimeEnvFile: options.runtimeEnvFile } : {}),
      ...(spending ? { budget: spending, ...(spending.periodHours === 744 ? { monthlyBudgetRub: spending.amountRub } : {}) }
        : previous.job.monthlyBudgetRub ? { monthlyBudgetRub: previous.job.monthlyBudgetRub } : {}),
      approveUpdate: async review => {
        console.error(`Обновляем приложение ${review.url}\nКомпоненты ${review.services.join(", ")}`);
        if (review.removedServices.length) console.error(`Будут остановлены компоненты ${review.removedServices.join(", ")}. Тома с данными сохраняются.`);
        if (options.yes) return true;
        if (!interactive) return false;
        const answer = await confirm({ message: "Применить проверенную новую версию?", initialValue: false });
        return !isCancel(answer) && answer;
      },
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const spec = await loadDeploymentSpec(previous.directory, previous.job);
  console.error(`Обновляем ${previous.job.projectName ?? spec.source}\nАдрес приложения ${previous.job.url}`);
  await runDeploymentCommand(spec.source, {
    ...options, updateJobId: previous.job.id, savedSettings: spec.settings,
    target: spec.target, ...(options.budget || options.budgetFile || spec.settings.budget ? {} : previous.job.monthlyBudgetRub ? { budget: String(previous.job.monthlyBudgetRub) } : {}),
  });
}
