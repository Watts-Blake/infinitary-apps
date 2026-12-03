import * as m from "@shared/i18n/messages.generated";
import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import { describe, expect, it, vi } from "vitest";
import {
  endTurn,
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { claudeSwitchCard } from "./hostCards";

fakeCrewTimersEachTest();

// The captain's claude-midtask answer: work whose Claude account ran out
// waits, and the captain's click on the switch card moves it to another
// Claude account on the same model, carrying the conversation.
describe("the Claude switch card's Move", () => {
  it("reopens each idle task on the spent account in the same conversation on the other account", async () => {
    const opus = { provider: CLAUDE_PROVIDER_ID, id: "claude-opus-5-5" };
    const crewmate = fakeCrewmate({ model: opus });
    const moved = fakeCrewmate({ model: opus });
    const { supervisor, cards, tasks, sessionSpecs, specs, inbox } = setup(crewmate, {
      routedModel: opus,
      crewmates: [moved],
      accounts: {
        selectForSpawn: () => "acct_max",
        reselectForResume: (_taskId, accountId) => ({
          ...(accountId ? { accountId } : {}),
          changed: false,
        }),
        labelOf: (accountId) => (accountId === "acct_pro" ? "alex+pro@example.com" : undefined),
      },
    });
    const { taskId, started } = await supervisor.intake.commission({
      title: "Fix the login timeout",
      intent: intentOf("do something"),
    });
    await started;
    await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(1));
    await endTurn(crewmate, taskId, "Waiting for the allowance.");
    expect(tasks.get(taskId)?.accountId).toBe("acct_max");
    // The captain's words that met the spent allowance, held to its reset.
    const held = inbox.enqueue(taskId, "Carry on with the login fix.");
    inbox.markDelivered([held]);
    inbox.releaseAfterProviderFailure([held], { notBefore: Date.now() + 2 * 60 * 60 * 1000 });
    const before = tasks.get(taskId);
    supervisor.cards.hostCards.raiseHostCard(
      claudeSwitchCard({
        from: { id: "acct_max", label: "alex@example.com" },
        to: { id: "acct_pro", label: "alex+pro@example.com" },
        tasks: ["Fix the login timeout"],
        across: false,
      }),
    );
    await tick();
    supervisor.cardActions.act("card-claude-switch-acct_max", "move");
    await vi.waitFor(() => expect(tasks.get(taskId)?.accountId).toBe("acct_pro"));
    await vi.waitFor(() =>
      expect(sessionSpecs.at(-1)?.binding).toMatchObject({ accountId: "acct_pro" }),
    );
    expect(tasks.get(taskId)).toMatchObject({
      status: "active",
      model: `${opus.provider}/${opus.id}`,
      branch: before?.branch,
      worktreeDir: before?.worktreeDir,
    });
    expect(specs.at(-1)).toMatchObject({ resumeToken: before?.sessionFile, model: opus });
    // The other account takes them at once, not at the spent account's reset.
    await vi.waitFor(() =>
      expect(moved.promptCalls.join("\n")).toContain("Carry on with the login fix."),
    );
    expect(crewmate.dispose).toHaveBeenCalled();
    expect(tasks.timeline(taskId).map((event) => [event.actor, event.text])).toContainEqual([
      "captain",
      m.crewmateClaudeSwitched({ account: "alex+pro@example.com" }),
    ]);
    expect(cards().find((card) => card.id === "card-claude-switch-acct_max")).toBeUndefined();
  });

  // INF-8296's plan, the captain's answer "First mate and crew": once the
  // account ran out, the host makes the same move by itself and says why.
  it("moves a task off a spent account by itself, saying so on its timeline as the host", async () => {
    const opus = { provider: CLAUDE_PROVIDER_ID, id: "claude-opus-5-5" };
    const crewmate = fakeCrewmate({ model: opus });
    const moved = fakeCrewmate({ model: opus });
    const { supervisor, tasks, sessionSpecs, inbox } = setup(crewmate, {
      routedModel: opus,
      crewmates: [moved],
      accounts: {
        selectForSpawn: () => "acct_max",
        reselectForResume: (_taskId, accountId) => ({
          ...(accountId ? { accountId } : {}),
          changed: false,
        }),
        labelOf: (accountId) => (accountId === "acct_pro" ? "alex+pro@example.com" : undefined),
      },
    });
    const { taskId, started } = await supervisor.intake.commission({
      title: "Fix the login timeout",
      intent: intentOf("do something"),
    });
    await started;
    await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(1));
    await endTurn(crewmate, taskId, "Waiting for the allowance.");
    const held = inbox.enqueue(taskId, "Carry on with the login fix.");
    inbox.markDelivered([held]);
    inbox.releaseAfterProviderFailure([held], { notBefore: Date.now() + 2 * 60 * 60 * 1000 });
    const answer = await supervisor.moves.switchAccount(taskId, "acct_pro", {
      fromLabel: "alex@example.com",
    });
    expect(answer.ok).toBe(true);
    expect(tasks.get(taskId)?.accountId).toBe("acct_pro");
    expect(sessionSpecs.at(-1)?.binding).toMatchObject({ accountId: "acct_pro" });
    await vi.waitFor(() =>
      expect(moved.promptCalls.join("\n")).toContain("Carry on with the login fix."),
    );
    expect(tasks.timeline(taskId).map((event) => [event.actor, event.text])).toContainEqual([
      "host",
      m.crewmateClaudeRanOutMoved({ from: "alex@example.com", account: "alex+pro@example.com" }),
    ]);
  });

  // The captain's keep-apart answer and review finding F4: work not yet
  // started that waits because its project's plan side has no room moves
  // across to the other side's account on the captain's click.
  it("moves work waiting to start on the project's spent side to the other side's account", async () => {
    const cross = vi.fn();
    const { supervisor } = setup(fakeCrewmate(), {
      accounts: {
        selectForSpawn: () => undefined,
        reselectForResume: () => ({ changed: false }),
        labelOf: () => undefined,
        waitingApart: (from) => (from === "acct_max" ? ["task-waiting"] : []),
        cross,
      },
    });
    supervisor.cards.hostCards.raiseHostCard(
      claudeSwitchCard({
        from: { id: "acct_max", label: "alex@example.com" },
        to: { id: "acct_seat", label: "alex@work.example" },
        tasks: [],
        starting: ["Write the release notes"],
        across: true,
      }),
    );
    await tick();
    expect(cross).not.toHaveBeenCalled();
    supervisor.cardActions.act("card-claude-switch-acct_max", "move");
    await vi.waitFor(() => expect(cross).toHaveBeenCalledWith("task-waiting", "acct_seat"));
    expect(cross).toHaveBeenCalledTimes(1);
  });
});
