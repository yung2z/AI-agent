import { END, START, StateGraph, StateSchema } from "@langchain/langgraph";
import { z } from "zod";
import type { ProjectAnalysis } from "../railpack.js";
import type { DependencyEvidence } from "./application-plan.js";
import { BudgetAnswerSchema, conversationAnswer } from "./conversation.js";
import { deploymentSettings, type DeploymentSettings } from "./settings.js";
import { UserBudgetSchema, budgetPeriod } from "./user-budget.js";

const BudgetDraftSchema = z.strictObject({ amountRub: UserBudgetSchema.shape.amountRub.nullable(), periodHours: UserBudgetSchema.shape.periodHours.nullable() });
export interface ConversationMessage { role: "user" | "assistant"; content: string }

export const IntentProposalSchema = z.strictObject({
  explanation: z.string().min(1).max(1800),
  answer: z.string().min(1).max(1200).nullable().default(null),
  question: z.string().min(1).max(400).nullable(),
  questionReason: z.enum(["unsupported-port", "unsupported-feature", "ambiguous-configuration"]).nullable().default(null),
  target: z.enum(["s3", "container-apps", "vm", "managed-kubernetes"]).nullable(),
  kind: z.enum(["frontend", "backend"]).nullable(),
  budget: UserBudgetSchema.nullable(),
  budgetDraft: BudgetDraftSchema.nullable().default(null),
  port: z.number().int().min(1025).max(65535).nullable(),
  portExplicit: z.boolean().default(false),
  healthPath: z.string().regex(/^\/[a-zA-Z0-9/_-]*$/).max(200).nullable(),
  staticDirectory: z.string().regex(/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/).max(100).nullable(),
  keepWarm: z.boolean().nullable(),
  purpose: z.enum(["test", "production"]).nullable(),
  expectedRps: z.number().int().min(0).max(1_000_000).nullable().default(null),
  profile: z.enum(["small", "standard"]).nullable().default(null),
  staticTrafficGb: z.number().min(0.001).max(100000).nullable().default(null),
  staticRequests: z.number().int().min(1).max(1000000000).nullable().default(null),
  database: z.enum(["existing", "managed", "compose", "none"]).nullable(),
  botMode: z.enum(["webhook", "polling"]).nullable(),
});
export type IntentProposal = z.infer<typeof IntentProposalSchema>;
export const IntentResponseSchema = IntentProposalSchema.omit({ budgetDraft: true, expectedRps: true }).extend({ budget: z.strictObject({
  amountRub: UserBudgetSchema.shape.amountRub.nullable(),
  period: BudgetAnswerSchema.shape.period,
}).nullable() });

// Consultation has no tariff data. Numeric price claims must wait for the executor's quote.
function deferUnverifiedPrice(text: string): string {
  const sentences = Array.from(new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(text), part => part.segment);
  return sentences.map(sentence => {
    const currency = /\d[\d\s.,]*\s*(?:₽|руб|rub|roubles?|rubles?)|(?:rub|₽)\s*\d/iu.test(sentence);
    const priceClaim = /\bcosts?\b|\bpriced?\b|\bcheaper\b|\bmore expensive\b|стои(?:т|мость)|обойд[её]тся|дороже|дешевле|цен[ау]/iu.test(sentence);
    if (!currency || !priceClaim) return sentence;
    return /[а-яё]/iu.test(sentence) ? "Стоимость покажет смета после сборки. " : "The deployment estimate will show the cost after the build. ";
  }).join("").trim();
}

/** The model extracts units and counts. Duration arithmetic belongs to the controller. */
export function normalizeIntentProposal(value: unknown): IntentProposal {
  const response = IntentResponseSchema.parse(value);
  const hours = { hour: 1, day: 24, week: 168, month: 744 };
  const draft = response.budget ? {
    amountRub: response.budget.amountRub,
    periodHours: response.budget.period ? response.budget.period.count * hours[response.budget.period.unit] : null,
  } : null;
  return IntentProposalSchema.parse({ ...response, answer: response.answer && deferUnverifiedPrice(response.answer),
    explanation: deferUnverifiedPrice(response.explanation), budgetDraft: draft,
    budget: draft?.amountRub && draft.periodHours ? draft : null });
}
export interface DeploymentIntentEvidence {
  analysis: ProjectAnalysis | null;
  dependencies: DependencyEvidence;
  compose: boolean;
  notes: string[];
  files: { name: string; text: string }[];
  availableTargets: IntentProposal["target"][];
  components?: { name: string; buildContext: string | null; image: string | null }[];
}
export interface IntentDecision { target: NonNullable<IntentProposal["target"]>; settings: DeploymentSettings; portProvided: boolean; summary: string }

export function applyIntent(proposal: IntentProposal, current: DeploymentSettings): DeploymentSettings {
  const changes = Object.fromEntries(Object.entries(proposal).filter(([key, value]) =>
    ["kind", "budget", "port", "healthPath", "staticDirectory", "keepWarm", "purpose", "expectedRps", "profile", "staticTrafficGb", "staticRequests"].includes(key) && value !== null));
  const database = proposal.database === null ? current.database : proposal.database === "none" || proposal.database === "compose" ? undefined :
    { ...current.database, mode: proposal.database, connectionVariable: current.database?.connectionVariable ?? "DATABASE_URL" };
  const bot = proposal.botMode === null ? current.bot : { ...current.bot, mode: proposal.botMode };
  return deploymentSettings({ ...current, ...changes, database, bot,
    compute: proposal.target === "vm" ? "vm" : "container", staticHosting: proposal.target === "s3" ? "s3" : "container" });
}

export function intentPlacementIssue(proposal: IntentProposal, evidence: DeploymentIntentEvidence): string | undefined {
  if (!proposal.target) return "Какой вариант размещения вам подходит?";
  if (evidence.compose && proposal.target !== "managed-kubernetes") return "Для этого Compose-проекта в агенте реализовано размещение компонентов в Managed Kubernetes. Compose на VM и перенос этого состава в Container Apps требуют отдельной реализации. Продолжить с Kubernetes?";
  if (proposal.target === "s3" && (evidence.compose || evidence.analysis?.isStaticFrontend !== true || proposal.kind === "backend" || proposal.database && proposal.database !== "none" || proposal.botMode))
    return "S3 раздаёт готовые файлы. Для обработки HTTP-запросов кодом приложения нужен работающий сервер. Обсудим размещение в контейнере или на VM?";
  if (!evidence.availableTargets.includes(proposal.target)) return "Этот вариант пока не настроен у владельца платформы. Предложите доступное размещение или уточните требования.";
  if (evidence.compose && (proposal.database === "managed" || proposal.database === "existing")) return "Этот Kubernetes-путь запускает PostgreSQL из Compose с постоянным томом. Подключение отдельной Managed PostgreSQL к этому плану ещё требует реализации. Подойдёт PostgreSQL в составе приложения?";
  if (!evidence.compose && proposal.target === "managed-kubernetes") return "Для текущего Kubernetes-исполнителя требуется описание компонентов Compose. Выберите контейнер или VM для этого приложения.";
  if (!evidence.compose && proposal.database === "compose") return "Для PostgreSQL из Compose нужен проект с конфигурацией компонентов. Подключаем существующую базу или создаём Managed PostgreSQL через VM-путь?";
  if (!evidence.compose && proposal.database && proposal.database !== "none" && proposal.target !== "vm") return "Подключение PostgreSQL для этого сценария выполняется через VM. Предложите VM или уточните потребность в базе.";
  if (!evidence.compose && ["explicit", "probable"].includes(evidence.dependencies.postgres.level) && proposal.database === null) return "Найдены признаки PostgreSQL. Подключаем существующую базу или создаём новую?";
  return undefined;
}

export function intentIssue(proposal: IntentProposal, evidence: DeploymentIntentEvidence): string | undefined {
  const placement = intentPlacementIssue(proposal, evidence);
  if (placement) return placement;
  if (!proposal.budget) {
    if (proposal.budgetDraft?.amountRub) return `На какой срок выделены ${proposal.budgetDraft.amountRub} ₽?`;
    if (proposal.budgetDraft?.periodHours) return `Какой общий лимит в рублях выделить на ${budgetPeriod(proposal.budgetDraft.periodHours)}?`;
    return "Какой общий бюджет в рублях и на какой срок выделить?";
  }
  return undefined;
}

export function mergeIntentProposal(previous: IntentProposal | null, candidate: IntentProposal, defaults: DeploymentSettings): IntentProposal {
  const known = Object.fromEntries(Object.entries(previous ?? {}).filter(([, value]) => value !== null));
  const changes = Object.fromEntries(Object.entries(candidate).filter(([, value]) => value !== null));
  const priorBudget = previous?.budget ?? previous?.budgetDraft ?? defaults.budget;
  const incomingBudget = candidate.budget ?? candidate.budgetDraft;
  const budgetDraft = { amountRub: incomingBudget?.amountRub ?? priorBudget?.amountRub ?? null,
    periodHours: incomingBudget?.periodHours ?? priorBudget?.periodHours ?? null };
  return IntentProposalSchema.parse({ ...candidate, ...known, ...changes, explanation: candidate.explanation, answer: candidate.answer, question: candidate.question, questionReason: candidate.questionReason,
    portExplicit: candidate.port === null ? previous?.portExplicit ?? false : candidate.portExplicit,
    budgetDraft, budget: budgetDraft.amountRub && budgetDraft.periodHours ? budgetDraft : null });
}

/** Only an accepted, validated proposal leaves the graph. Cloud actions remain in the executors. */
export async function negotiateDeployment(evidence: DeploymentIntentEvidence, initial: string, defaults: DeploymentSettings, callbacks: {
  propose: (evidence: DeploymentIntentEvidence, messages: ConversationMessage[], current: DeploymentSettings, agreed: IntentProposal | null) => Promise<IntentProposal>;
  ask: (message: string) => Promise<string>;
  present: (proposal: IntentProposal, settings: DeploymentSettings, issue?: string) => void;
  record?: (messages: ConversationMessage[], proposal: IntentProposal | null) => Promise<void>;
}, signal: AbortSignal): Promise<IntentDecision> {
  const State = new StateSchema({
    messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string() })).default([]), settings: z.custom<DeploymentSettings>(),
    proposal: IntentProposalSchema.nullable().default(null),
    question: z.string().nullable().default(null), ready: z.boolean().default(false), accepted: z.boolean().default(false), retryQuestion: z.boolean().default(false),
  });
  const graph = new StateGraph(State)
    .addNode("propose", async state => {
      signal.throwIfAborted();
      const candidate = IntentProposalSchema.parse(await callbacks.propose(evidence, state.messages, state.settings, state.proposal));
      if (!candidate.target && !state.proposal?.target) {
        const recommended = evidence.compose ? "managed-kubernetes" : evidence.analysis?.isStaticFrontend === true ? "s3" : "container-apps";
        if (evidence.availableTargets.includes(recommended)) candidate.target = recommended;
      }
      const proposal = mergeIntentProposal(state.proposal, candidate, state.settings);
      const issue = intentIssue(proposal, evidence) ?? (proposal.questionReason ? proposal.question ?? undefined : undefined);
      let question = issue ?? null;
      let ready = !issue;
      // Partial information survives clarifications. Incompatible placement stays advisory.
      let settings = deploymentSettings({ ...state.settings, ...(proposal.budget ? { budget: proposal.budget } : {}) });
      if (proposal.target) {
        try { settings = applyIntent(proposal, state.settings); }
        catch { ready = false; question = "Параметры размещения несовместимы. Уточните выбор сервера, базы данных и способа запуска бота."; }
      }
      callbacks.present(proposal, settings, issue);
      const content = [intentPlacementIssue(proposal, evidence) ?? proposal.answer ?? proposal.explanation, question].filter(Boolean).join("\n");
      const messages: ConversationMessage[] = [...state.messages, { role: "assistant", content }];
      await callbacks.record?.(messages, proposal);
      return { proposal, settings, question, ready, messages };
    })
    .addNode("reply", async state => {
      const message = state.question ? state.question + (state.ready ? " Enter — принять предложенный вариант." : "") : "Можно изменить план или спросить про другие варианты. Enter — принять план.";
      const raw = await callbacks.ask(message);
      signal.throwIfAborted();
      if (!raw.trim() && state.ready) return { accepted: true };
      const reply = raw.trim() ? conversationAnswer(raw, 4000) : "";
      const messages: ConversationMessage[] = [...state.messages, { role: "user", content: reply }];
      await callbacks.record?.(messages, state.proposal);
      return { messages, retryQuestion: !reply };
    })
    .addEdge(START, "propose").addEdge("propose", "reply")
    .addConditionalEdges("reply", state => state.accepted ? END : state.retryQuestion ? "reply" : "propose").compile();
  const messages: ConversationMessage[] = initial.trim() ? [{ role: "user", content: conversationAnswer(initial, 4000) }] : [];
  await callbacks.record?.(messages, null);
  const result = await graph.invoke({ messages, settings: defaults }, { recursionLimit: 80, signal });
  if (!result.accepted || !result.proposal?.target) throw new Error("План размещения не согласован.");
  return { target: result.proposal.target, settings: result.settings, portProvided: result.proposal.port !== null && (!evidence.compose || result.proposal.portExplicit), summary: result.proposal.explanation };
}
