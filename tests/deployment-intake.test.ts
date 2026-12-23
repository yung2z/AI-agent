import { expect, it, vi } from "vitest";
import { collectDeploymentRequest, interactiveAction, parseDeploymentRequest } from "../src/deploy/deployment-intake.js";

it("extracts a source without discarding the user's wishes", async () => {
  const request = "Хочу на S3 https://github.com/mdn/todo-react, до 100 рублей на месяц";
  const ask = vi.fn();
  expect(await collectDeploymentRequest(request, ask)).toEqual({ source: "https://github.com/mdn/todo-react", request });
  expect(ask).not.toHaveBeenCalled();
});
it("clarifies an invalid source and retains the initial brief", async () => {
  const ask = vi.fn().mockResolvedValueOnce("https://github.com/mdn/todo-react");
  const result = await collectDeploymentRequest("Хочу статику на S3 до 100 рублей", ask);
  expect(result?.request).toContain("Хочу статику на S3 до 100 рублей");
  expect(result?.source).toBe("https://github.com/mdn/todo-react");
  expect(ask).toHaveBeenCalledTimes(1);
});
it("never selects arbitrarily among multiple URLs or accepts a non-GitHub source", () => {
  expect(parseDeploymentRequest("https://github.com/a/b https://github.com/c/d").source).toBeUndefined();
  expect(parseDeploymentRequest("https://evil.example/repo").source).toBeUndefined();
  expect(parseDeploymentRequest("https://github.com/a/b/tree/main").issue).toContain("корень");
});
it("can cancel missing-source clarification and routes management separately", async () => {
  expect(await collectDeploymentRequest("хочу деплой", async () => undefined)).toBeUndefined();
  expect(interactiveAction("проекты")).toBe("projects");
  expect(interactiveAction("как удалить проекты?")).toBe("projects");
  expect(interactiveAction("покажи мои приложения")).toBe("projects");
  expect(interactiveAction("обнови https://app.example")).toBe("update");
  expect(interactiveAction("на S3 https://github.com/a/b")).toBe("deploy");
  expect(interactiveAction("Покажи план деплоя https://github.com/a/b")).toBe("deploy");
});
