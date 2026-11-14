import { expect, it } from "vitest";
import { componentCommand } from "../src/deploy/component-command.js";
import type { ComposeServicePlan } from "../src/deploy/compose-plan.js";
const service: ComposeServicePlan = { environment: {}, dependsOn: [], dependencyConditions: {}, volumes: [], ports: [8000] };
it("retains image argv after initialization without interpolating its arguments", () => {
  expect(componentCommand({ ...service, initialization: ["sh", "/app/scripts/start.sh"], imageCommand: ["python", "-m", "app", "a b"] }))
    .toEqual({ entrypoint: ["/bin/sh", "-c"], command: ['sh /app/scripts/start.sh && exec "$@"', "deploy-agent-start", "python", "-m", "app", "a b"] });
});
it("requires an actual image command and leaves ordinary startup unchanged", () => {
  expect(componentCommand(service)).toEqual({});
  expect(() => componentCommand({ ...service, initialization: ["sh", "start.sh"] })).toThrow(/команда образа/);
});
it("preserves the image entrypoint when only its command is overridden", () => {
  const result = componentCommand({ ...service, initialization: ["sh", "prepare.sh"], command: ["serve", "a b"],
    imageCommand: ["/entrypoint", "default"], imageEntrypoint: ["/entrypoint"] });
  expect(result.command?.slice(2)).toEqual(["/entrypoint", "serve", "a b"]);
});
it("honors a Compose entrypoint override without appending the original image command", () => {
  const result = componentCommand({ ...service, initialization: ["sh", "prepare.sh"], entrypoint: ["/custom", "arg"],
    imageCommand: ["/entrypoint", "default"], imageEntrypoint: ["/entrypoint"] });
  expect(result.command?.slice(2)).toEqual(["/custom", "arg"]);
});
