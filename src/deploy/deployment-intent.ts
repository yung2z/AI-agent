import { END, START, StateGraph, StateSchema } from "@langchain/langgraph";
import { z } from "zod";
import type { ProjectAnalysis } from "../railpack.js";
import type { DependencyEvidence } from "./application-plan.js";
import { BudgetAnswerSchema, conversationAnswer } from "./conversation.js";
import { deploymentSettings, type DeploymentSettings } from "./settings.js";
import { UserBudgetSchema } from "./user-budget.js";

export const IntentProposalSchema = z.strictObject({
  explanation: z.string().min(1).max(1800),
  question: z.string().min(1).max(400).nullable(),
  target: z.enum(["s3", "container-apps", "vm", "managed-kubernetes"]).nullable(),
  kind: z.enum(["frontend", "backend"]).nullable(),
  budget: UserBudgetSchema.nullable(),
  port: z.number().int().min(1025).max(65535).nullable(),
  healthPath: z.string().regex(/^\/[a-zA-Z0-9/_-]*$/).max(200).nullable(),
  staticDirectory: z.string().regex(/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/).max(100).nullable(),
  keepWarm: z.boolean().nullable(),
  purpose: z.enum(["test", "production"]).nullable(),
  expectedRps: z.number().int().min(0).max(1_000_000).nullable(),
  profile: z.enum(["small", "standard"]).nullable().default(null),
  staticTrafficGb: z.number().min(0.001).max(100000).nullable().default(null),
  staticRequests: z.number().int().min(1).max(1000000000).nullable().default(null),
  database: z.enum(["existing", "managed", "none"]).nullable(),
  botMode: z.enum(["webhook", "polling"]).nullable(),
});
export type IntentProposal = z.infer<typeof IntentProposalSchema>;
export const IntentResponseSchema = IntentProposalSchema.extend({ budget: z.strictObject({
  amountRub: UserBudgetSchema.shape.amountRub,
  period: BudgetAnswerSchema.shape.period.unwrap(),
}).nullable() });

/** The model extracts units and counts. Duration arithmetic belongs to the controller. */
export function normalizeIntentProposal(value: unknown): IntentProposal {
  const response = IntentResponseSchema.parse(value);
  const hours = { hour: 1, day: 24, week: 168, month: 744 };
  return IntentProposalSchema.parse({ ...response, budget: response.budget ? {
    amountRub: response.budget.amountRub,
    periodHours: response.budget.period.count * hours[response.budget.period.unit],
  } : null });
}
export interface DeploymentIntentEvidence {
  analysis: ProjectAnalysis | null;
  dependencies: DependencyEvidence;
  compose: boolean;
  notes: string[];
  files: { name: string; text: string }[];
  availableTargets: IntentProposal["target"][];
}
export interface IntentDecision { target: NonNullable<IntentProposal["target"]>; settings: DeploymentSettings; portProvided: boolean; summary: string }

export function applyIntent(proposal: IntentProposal, current: DeploymentSettings): DeploymentSettings {
  const changes = Object.fromEntries(Object.entries(proposal).filter(([key, value]) =>
    ["kind", "budget", "port", "healthPath", "staticDirectory", "keepWarm", "purpose", "expectedRps", "profile", "staticTrafficGb", "staticRequests"].includes(key) && value !== null));
  const database = proposal.database === null ? current.database : proposal.database === "none" ? undefined :
    { ...current.database, mode: proposal.database, connectionVariable: current.database?.connectionVariable ?? "DATABASE_URL" };
  const bot = proposal.botMode === null ? current.bot : { ...current.bot, mode: proposal.botMode };
  return deploymentSettings({ ...current, ...changes, database, bot,
    compute: proposal.target === "vm" ? "vm" : "container", staticHosting: proposal.target === "s3" ? "s3" : "container" });
}

export function intentIssue(proposal: IntentProposal, evidence: DeploymentIntentEvidence): string | undefined {
  if (!proposal.target) return "Какой вариант размещения вам подходит?";
  if (!evidence.availableTargets.includes(proposal.target)) return "Этот вариант пока не настроен у владельца платформы. Предложите доступное размещение или уточните требования.";
  if (proposal.target === "s3" && (evidence.compose || evidence.analysis?.isStaticFrontend !== true || proposal.kind === "backend" || proposal.database && proposal.database !== "none" || proposal.botMode))
    return "S3 подходит для статических файлов. Для найденного приложения выберите серверное размещение или уточните состав проекта.";
  if (evidence.compose && proposal.target !== "managed-kubernetes") return "Для проекта с Compose сейчас доступно облачное размещение компонентов в Kubernetes. Размещение Compose на VM ещё не подключено.";
  if (!evidence.compose && proposal.target === "managed-kubernetes") return "Для текущего Kubernetes-исполнителя требуется описание компонентов Compose. Выберите контейнер или VM для этого приложения.";
  if (!evidence.compose && proposal.database && proposal.database !== "none" && proposal.target !== "vm") return "Подключение PostgreSQL для этого сценария выполняется через VM. Предложите VM или уточните потребность в базе.";
  if (!evidence.compose && ["explicit", "probable"].includes(evidence.dependencies.postgres.level) && proposal.database === null) return "Найдены признаки PostgreSQL. Подключаем существующую базу или создаём новую?";
  if (!proposal.budget) return "Какой общий бюджет в рублях и на какой срок выделить?";
  return undefined;
}

/** Only an accepted, validated proposal leaves the graph. Cloud actions remain in the executors. */
export async function negotiateDeployment(evidence: DeploymentIntentEvidence, initial: string, defaults: DeploymentSettings, callbacks: {
  propose: (evidence: DeploymentIntentEvidence, messages: string[], current: DeploymentSettings) => Promise<IntentProposal>;
  ask: (message: string) => Promise<string>;
  present: (proposal: IntentProposal, settings: DeploymentSettings) => void;
}, signal: AbortSignal): Promise<IntentDecision> {
  const State = new StateSchema({
    messages: z.array(z.string()).default([]), settings: z.custom<DeploymentSettings>(),
    proposal: IntentProposalSchema.nullable().default(null),
    question: z.string().nullable().default(null), ready: z.boolean().default(false), accepted: z.boolean().default(false),
  });
  const graph = new StateGraph(State)
    .addNode("propose", async state => {
      signal.throwIfAborted();
      const proposal = IntentProposalSchema.parse(await callbacks.propose(evidence, state.messages, state.settings));
      const issue = intentIssue(proposal, evidence);
      let question = proposal.question ?? issue ?? null;
      let ready = !issue;
      // Partial information survives clarifications. Incompatible placement stays advisory.
      let settings = deploymentSettings({ ...state.settings, ...(proposal.budget ? { budget: proposal.budget } : {}) });
      if (ready) {
        try { settings = applyIntent(proposal, state.settings); }
        catch { ready = false; question = "Параметры размещения несовместимы. Уточните выбор сервера, базы данных и способа запуска бота."; }
      }
      callbacks.present(proposal, settings);
      return { proposal, settings, question, ready, messages: [...state.messages, `Предложение агента: ${proposal.explanation}`, ...(question ? [`Вопрос агента: ${question}`] : [])] };
    })
    .addNode("reply", async state => {
      const message = state.question ? state.question + (state.ready ? " Enter — принять предложенный вариант." : "") : "Что изменить в предложении? Нажмите Enter, чтобы принять план.";
      const raw = await callbacks.ask(message);
      signal.throwIfAborted();
      if (!raw.trim() && state.ready) return { accepted: true };
      const reply = raw.trim() ? conversationAnswer(raw, 4000) : "Предложи подходящий вариант на основе анализа и уже указанных требований.";
      return { messages: [...state.messages, reply] };
    })
    .addEdge(START, "propose").addEdge("propose", "reply")
    .addConditionalEdges("reply", state => state.accepted ? END : "propose").compile();
  const result = await graph.invoke({ messages: initial.trim() ? [conversationAnswer(initial, 4000)] : [], settings: defaults }, { recursionLimit: 80, signal });
  if (!result.accepted || !result.proposal?.target) throw new Error("План размещения не согласован.");
  return { target: result.proposal.target, settings: result.settings, portProvided: result.proposal.port !== null, summary: result.proposal.explanation };
}
