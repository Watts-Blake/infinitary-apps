import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { bundleAxiProcess } from "../../../tests/helpers/axiProcessBundle";
import {
  api,
  commit,
  gate,
  model,
  placedWorldHooks,
  world,
} from "../../../tests/helpers/placedWorld";
import { collectEach, keptBy } from "../../../tests/helpers/shellAnswers";
import { renderAppToolReply } from "../axi/appToolCommands";
import { TASK_AXI_COMMAND } from "../axi/appToolRegistry";
import { APP_COMMAND_TOOL_NAME, AXI_ADDRESS_ENV, AXI_KEY_ENV } from "../axi/names";
import { CONTRACT_CHANGES } from "../connection/contractChanges";
import { crewGuideCommand, crewGuideText } from "../prompts/crewGuides";

// Five times the shell case's fastest 8.22 s on Linux, rounded up (docs/test-cohorts.md).
vi.setConfig({ testTimeout: 45_000 });
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);
placedWorldHooks({ now: Date.now, reset: () => {} });

const command = crewGuideCommand("cards");
const withoutGuides = { changes: CONTRACT_CHANGES.names.filter((name) => name !== "crew-guides") };
const taskReplies = keptBy(TASK_AXI_COMMAND, (verb, reply, help) =>
  renderAppToolReply(TASK_AXI_COMMAND, verb, reply, help),
);

function instructions() {
  return api.requests
    .at(-1)
    ?.body.system?.map((part) => part.text)
    .join("\n");
}

function expectInlineGuide() {
  const prompt = instructions();
  expect(prompt).not.toContain(command);
  expect(prompt).toContain(crewGuideText("cards"));
}

// A reviewer was told to open the cards guide but had no such command. After a restart
// it must still read the whole guide, inline if the computer no longer supports guides.
it.each(["shell", "command tool", "inline", "pending open"] as const)(
  "delivers the full cards guide to a reviewer after the work computer restarts (%s)",
  async (route) => {
    // No command can fall back to the test runner's own task channel.
    vi.stubEnv(AXI_ADDRESS_ENV, undefined);
    vi.stubEnv(AXI_KEY_ENV, undefined);
    // A reconnect can change guide support after the prompt is built, even
    // while the first open waits for browser policy and has no session yet.
    const pending = route === "pending open" ? { reached: gate(), release: gate() } : undefined;
    const at = await world(undefined, {
      ...(route === "shell" ? { jobs: true, taskChannel: await bundleAxiProcess() } : {}),
      browsers: () =>
        pending && {
          heardFact: () => {},
          heardFrame: () => {},
          heardEvent: () => {},
          beforeWork: async (_device, task) => {
            if (task === "t-list") return;
            pending.reached.open();
            await pending.release.held;
          },
        },
    });
    const home = at.home();
    model([{ text: "Writing the shopping list." }]);
    await at.start("t-list", "Write a shopping list with milk.");
    await expect.poll(() => home.tasks.get("t-list")?.activity).toBe("idle");
    const work = at.folders("t-list").work;
    writeFileSync(join(work, "list.md"), "- milk\n");
    const head = await commit(work, "docs: add the shopping list");
    model([{ text: "Reading the list." }]);
    const review = await home.supervisor.intake.commission({
      title: "Review the shopping list",
      intent: { goal: "Review the list.", userWords: "Write a shopping list with milk." },
      shape: { review_of: "t-list" },
    });
    if (pending) {
      // An unsupported effort produces one fallback notice per opening, not
      // a second one when the instructions have to change before dispatch.
      home.tasks.updateFields(review.taskId, { reasoning: "persistent" }, "firstmate");
      try {
        await pending.reached.held;
        await at.restartComputer(withoutGuides);
        await at.inReach();
      } finally {
        pending.release.open();
      }
    }
    await review.started;
    const id = review.taskId;
    await expect.poll(() => home.tasks.get(id)?.activity).toBe("idle");
    expect(home.tasks.get(id)?.delivery?.headSha).toBe(head);
    if (pending) {
      expectInlineGuide();
      const notices = home.tasks.timeline(id).filter((entry) => entry.data?.persistent);
      expect(notices.map((entry) => entry.data?.persistent)).toMatchObject([{ sent: "max" }]);
      return;
    }
    expect(instructions()).toContain(command);

    await at.restartComputer(route === "inline" ? withoutGuides : {});
    await at.inReach(id);
    const done = "Finished reading the rules.";
    const answers = route === "shell" ? collectEach([command], taskReplies, done) : undefined;
    if (route === "command tool")
      model([{ tools: [{ name: APP_COMMAND_TOOL_NAME, args: { command } }] }, { text: done }]);
    if (route === "inline") model([{ text: done }]);
    await home.supervisor.steer.steerCrewmate(id, "Check the rules for a review card.");
    await expect.poll(() => home.tasks.get(id)?.outcome).toBe(done);

    if (route === "inline") return expectInlineGuide();
    expect(instructions()).toContain(command);
    const guide = crewGuideText("cards", { folders: { evidenceDir: at.folders(id).evidence } });
    if (answers) {
      expect(answers[0]?.exit, answers[0]?.output.slice(0, 200)).toBe(0);
      expect(answers[0]?.output).toContain(guide);
    } else {
      expect(api.requests.at(-1)?.body.messages?.at(-1)?.content).toMatchObject([
        { type: "tool_result", content: expect.stringContaining(guide) },
      ]);
    }
  },
);
