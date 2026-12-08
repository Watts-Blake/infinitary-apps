import { createHash } from "node:crypto";
import {
  emptyValidation,
  type ValidationForgeWrite,
  type ValidationScenario,
} from "@shared/liveValidation";
import type { GithubWriteInput } from "../../src/core/forge/api";
import type { TaskService } from "../../src/core/tasks/taskService";
import { seedDelivery } from "./taskDelivery";

export const OPEN_VALIDATION = "open-validation-change";

export function seedValidationForgeWrite(
  tasks: TaskService,
  task: string,
  head: string,
  host: string,
  { method, path, body }: GithubWriteInput,
  options: { unbound?: boolean; publication?: { repoId: string; branch: string } } = {},
): ValidationForgeWrite {
  const write = {
    host,
    method,
    path,
    ...(body === undefined ? {} : { bodyDigest: createHash("sha256").update(body).digest("hex") }),
  };
  const scenario: ValidationScenario = {
    id: "meter-source-check",
    source: "Check the meter fix before publishing delivery.",
    importance: "required",
    action: "Run the source check on a disposable change request.",
    expected: "The check reads the meter source on the probe branch.",
    adverse: "No check runs against the delivery branch.",
    environment: "A separate branch in the meter project.",
    signal: "The check reports the source version it read.",
    boundary: "The project’s source check on a change request.",
  };
  seedDelivery(tasks, task, {
    liveValidation: {
      ...emptyValidation(),
      scenarioRevision: 1,
      scenarios: [scenario],
      permissions: [
        {
          request: {
            kind: "effect",
            id: OPEN_VALIDATION,
            head,
            scenario: scenario.id,
            action: `${method} ${path}`,
            destination: host,
            audience: "Project collaborators",
            visibility: "others",
            persistent: true,
            purpose: "Check the source without publishing the delivery change.",
            lastingEffects: "The host keeps a change request and any check runs it starts.",
            cleanup: "Close the probe change request without merging it.",
            access: "Write access to the project’s change requests",
            preChange: false,
            prerequisitePublication: options.publication !== undefined,
            ...(options.publication ? { publication: options.publication } : {}),
            ...(options.unbound ? {} : { forgeWrite: write }),
          },
          scenario,
          state: "approved",
          at: 1,
        },
      ],
    },
  });
  return write;
}
