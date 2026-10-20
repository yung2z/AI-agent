import { END, START, StateGraph } from "@langchain/langgraph";
import { AgentState } from "./state.js";
import { createNodes, type NodeDependencies } from "./nodes.js";

// Две попытки всего, включая первоначальную. HTTP-retries настроены отдельно.
export const MAX_PLAN_ATTEMPTS = 2;

export function createAgentGraph(deps: NodeDependencies) {
  const nodes = createNodes(deps);
  return new StateGraph(AgentState)
    .addNode("prepare", nodes.prepare)
    .addNode("propose", nodes.plan)
    .addNode("validate", nodes.validate)
    .addNode("fail", () => ({
      status: "failed" as const,
      error: "Ответ не соответствует схеме; лимит попыток исчерпан.",
    }))
    .addEdge(START, "prepare")
    .addConditionalEdges("prepare", (state) => state.status === "failed" ? END : "propose")
    .addConditionalEdges("propose", (state) => state.status === "failed" ? END : "validate")
    .addConditionalEdges("validate", (state) => {
      if (state.status === "completed") return END;
      return state.attempts < MAX_PLAN_ATTEMPTS ? "propose" : "fail";
    })
    .addEdge("fail", END)
    .compile();
}
