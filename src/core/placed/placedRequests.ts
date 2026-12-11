import { HERE } from "@shared/deviceNames";
import type { InvokeRequest, InvokeResponse, WorkInvokeChannel } from "@shared/ipc";
import type { PlacedEventRecord } from "@shared/work";
import { DeviceOutOfReachError } from "../connection/connection";
import { errorText } from "../personal/errorText";
import type { SecretUsesElsewhere } from "../session/tools";
import { TaskService } from "../tasks/taskService";
import type { PlacedHost } from "./crewMachines";
import {
  answerCall,
  type CallbackReach,
  discoverReports,
  NotHeldHere,
  replayReports,
} from "./placedCallbacks";
import { keepsCallAnswer, reportOf } from "./placedLedger";
import { metCutOff, type PlacedSession } from "./placedSession";
import type { PlacedSessionsOptions } from "./placedSessions";
import { type Device, heldSession, type Placed } from "./placedState";
import { NO_PLACED_TASK } from "./placedWork";

/**
 * The work requests a computer that runs work asks about a task it holds
 * for this home, answered for `PlacedSessions` (docs/helper.md, "The home's
 * side", "Work requests"): a browser's fact and pictures, a Secrets use
 * decided here, the numbered events taken once each and in order, and each
 * durable tool callback done once by the task's open session and kept in its
 * `PlacedLedger` before it is returned.
 */

/** What answering work requests reads of the home's side (`PlacedSessions`). */
export type RequestsReach = {
  /** What answering a callback reads of the home's side (`placedCallbacks.ts`). */
  readonly callbackReach: CallbackReach;
  /** The supervisor, once it exists. */
  host(): PlacedHost | undefined;
  log(line: string): void;
  /** The task's state, kept from the first ask on (`loadPlaced`). */
  load(task: string, deviceId: string): Placed;
  device(deviceId: string): Device;
  nameOf(deviceId: string): string;
  /** Lets each of the computer's caught-up tasks go on (`PlacedSessions.release`). */
  release(deviceId: string): void;
  /** Compares the computer's answer once every event it counted is in (`PlacedSessions.settleSaid`). */
  settleSaid(placed: Placed): Promise<boolean>;
  /** Asks an owed open again at a turn's end (`PlacedSessions.reopenIfOwed`). */
  reopenIfOwed(placed: Placed): void;
};

export class PlacedRequests {
  /**
   * Each task's Secrets uses on the computer that runs it, as its session
   * last named them: a program that ends while its task closes is still
   * heard, and once its conversation there is gone its uses end, so a
   * program that outlives its task records `unknown`.
   */
  private readonly secretUses = new Map<string, SecretUsesElsewhere>();

  constructor(
    private readonly options: Pick<
      PlacedSessionsOptions,
      "tasks" | "devices" | "browsers" | "refreshSignIns" | "beforeKept" | "now"
    >,
    private readonly reach: RequestsReach,
  ) {}

  async answer<C extends WorkInvokeChannel>(
    deviceId: string,
    channel: C,
    request: InvokeRequest<C>[0],
  ): Promise<InvokeResponse<C>> {
    const asked = request as { task: string; callId?: string };
    // A browser that stops as its task closes copies a saved sign-in back
    // after the close (docs/task-browser.md, "On another computer").
    const copyBack =
      channel === "inf:work:browser-event" &&
      (request as InvokeRequest<"inf:work:browser-event">[0]).event.kind === "sign-in";
    // A Secrets program started there tells how it ended after the close too.
    const secretEnded =
      channel === "inf:work:secret-use" &&
      (request as InvokeRequest<"inf:work:secret-use">[0]).input.op === "ended";
    const task = () => this.taskOn(asked.task, deviceId, copyBack || secretEnded);
    const record = task();
    // A browser's fact and pictures are said once, and the next says it whole.
    if (channel === "inf:work:browser") {
      const { fact, unstarted } = request as InvokeRequest<"inf:work:browser">[0];
      this.options.browsers?.()?.heardFact(deviceId, asked.task, fact, unstarted);
      return { ok: true } as InvokeResponse<C>;
    }
    if (channel === "inf:work:browser-frame") {
      const { frame } = request as InvokeRequest<"inf:work:browser-frame">[0];
      this.options.browsers?.()?.heardFrame(asked.task, frame);
      return { ok: true } as InvokeResponse<C>;
    }
    // An audit event is never kept in the call ledger: each one would cost
    // two synced appends and a lasting line. A repeat reaches the collector
    // again under the same `infinitary.audit.id`, by which a collector can
    // drop it (docs/audit-stream.md).
    if (channel === "inf:work:browser-event") {
      const { event } = request as InvokeRequest<"inf:work:browser-event">[0];
      const browsers = this.options.browsers?.();
      if (event.kind === "audit" && browsers) {
        browsers.heardEvent(deviceId, asked.task, event);
        return { ok: true } as InvokeResponse<C>;
      }
    }
    if (channel === "inf:work:browser-sign-in") {
      const { site } = request as InvokeRequest<"inf:work:browser-sign-in">[0];
      return {
        signIn: this.options.browsers?.()?.automaticSignIn?.(asked.task, site),
      } as InvokeResponse<C>;
    }
    // A Secrets use there is decided here; its values go once and are never kept
    // in the call ledger (docs/secrets.md, "On a computer that runs work").
    if (channel === "inf:work:secret-use" || channel === "inf:work:secret-take") {
      const uses = TaskService.isClosed(record)
        ? this.secretUses.get(asked.task)
        : (await this.live(this.reach.load(asked.task, deviceId))).callbacks?.secretUses;
      if (!uses) throw new Error("That tool is not this task's.");
      this.secretUses.set(asked.task, uses);
      const computer = { id: deviceId, label: this.reach.nameOf(deviceId) };
      if (channel === "inf:work:secret-take") {
        const { request: use } = request as InvokeRequest<"inf:work:secret-take">[0];
        return (await uses.take(computer, use, asked.callId ?? "")) as InvokeResponse<C>;
      }
      const { input } = request as InvokeRequest<"inf:work:secret-use">[0];
      return (await uses.use(computer, input)) as InvokeResponse<C>;
    }
    // An ask to keep a secret there is raised on this Mac's own card; it carries no value.
    if (channel === "inf:work:secret-ask") {
      const uses = (await this.live(this.reach.load(asked.task, deviceId))).callbacks?.secretUses;
      if (!uses?.ask) throw new Error("That tool is not this task's.");
      this.secretUses.set(asked.task, uses);
      const { input } = request as InvokeRequest<"inf:work:secret-ask">[0];
      return (await uses.ask(
        { id: deviceId, label: this.reach.nameOf(deviceId) },
        input,
      )) as InvokeResponse<C>;
    }
    // A bring there is raised on this Mac's own card; its delivery carries
    // values, so it is never kept in the call ledger.
    if (channel === "inf:work:secret-bring") {
      const uses = (await this.live(this.reach.load(asked.task, deviceId))).callbacks?.secretUses;
      if (!uses?.bring) throw new Error("That tool is not this task's.");
      // Kept so a restart or close there withdraws a waiting bring (`secretUsesGone`).
      this.secretUses.set(asked.task, uses);
      const { input } = request as InvokeRequest<"inf:work:secret-bring">[0];
      return (await uses.bring(
        { id: deviceId, label: this.reach.nameOf(deviceId) },
        input,
        asked.callId ?? "",
      )) as InvokeResponse<C>;
    }
    if (channel === "inf:work:browser-policy") {
      return {
        installedOnly: this.options.browsers?.()?.installedOnly?.() === true,
      } as InvokeResponse<C>;
    }
    if (channel === "inf:work:private-sites") {
      return {
        sites: this.options.browsers?.()?.privateSiteList?.(asked.task) ?? [],
      } as InvokeResponse<C>;
    }
    const placed = this.reach.load(asked.task, deviceId);
    if (channel === "inf:work:events") {
      const { events } = request as InvokeRequest<"inf:work:events">[0];
      const device = this.reach.device(deviceId);
      const contact = device.contact;
      const run = placed.chain.then(() => this.events(placed, events, device, contact));
      placed.chain = run.catch(() => undefined);
      return run as Promise<InvokeResponse<C>>;
    }
    const callId = asked.callId as string;
    // A repeat joins the lookup and the durable write as well as the callback itself.
    const running = placed.calling.get(callId);
    if (running) return running as Promise<InvokeResponse<C>>;
    const work = this.answerOnce(placed, callId, channel, request, task);
    placed.calling.set(callId, work);
    try {
      return (await work) as InvokeResponse<C>;
    } finally {
      placed.calling.delete(callId);
    }
  }

  private taskOn(taskId: string, deviceId: string, canFinishClosed: boolean) {
    const record = this.options.tasks.get(taskId);
    if (record?.deviceId !== deviceId) throw new Error(NO_PLACED_TASK);
    if (!canFinishClosed && TaskService.isClosed(record))
      throw new Error(`That task is closed on ${HERE.this}.`);
    return record;
  }

  private async answerOnce(
    placed: Placed,
    callId: string,
    channel: WorkInvokeChannel,
    request: unknown,
    checkTask: () => void,
  ): Promise<unknown> {
    const durable = keepsCallAnswer(channel);
    if (durable) {
      const kept = await placed.ledger.answered(callId);
      checkTask(); // The task can close or move while the old file is read.
      if (kept) {
        if (kept.error !== undefined) throw new Error(kept.error);
        return kept.answer;
      }
      // Discover old reports before taking a new one, or a late scan could replay it too.
      if (channel === "inf:work:report" && !placed.replays) {
        await discoverReports(placed);
        checkTask();
      }
    }
    let answer: unknown;
    try {
      answer = await answerCall(
        this.reach.callbackReach,
        {
          task: placed.task,
          deviceId: placed.deviceId,
          ledger: placed.ledger,
          live: () => this.live(placed),
        },
        channel,
        request as Record<string, unknown>,
      );
    } catch (caught) {
      // Not held here yet is asked again; every other durable refusal is kept as the answer.
      if (durable && !(caught instanceof NotHeldHere))
        await placed.ledger.keep({
          callId,
          channel,
          after: placed.through,
          error: errorText(caught),
        });
      throw caught;
    }
    if (durable)
      await placed.ledger.keep({
        callId,
        channel,
        after: placed.through,
        answer,
        ...reportOf(channel, request),
      });
    return answer;
  }

  /** The task's conversation, open on this Mac: opened by the supervisor when nothing holds it. */
  async live(placed: Placed): Promise<PlacedSession> {
    const held = heldSession(placed);
    if (held) return held;
    const host = this.reach.host();
    if (!host) throw new NotHeldHere(`${HERE.This} is still starting.`);
    // Asked before its roster was read: where its folders are comes first.
    const device = this.reach.device(placed.deviceId);
    while (!device.roster) {
      if (!this.options.devices.inReach(device.id))
        throw new NotHeldHere("That computer is out of reach.");
      await device.rostered;
    }
    if (!placed.adopting) {
      placed.adoptingSince = this.options.now();
      placed.adopting = host.adopt(placed.task).finally(() => {
        placed.adopting = undefined;
        placed.adoptingSince = undefined;
      });
    }
    try {
      await placed.adopting.then(() => host.settled(placed.task));
    } catch (caught) {
      this.reach.log(`could not open ${placed.task}'s conversation here: ${errorText(caught)}`);
      throw new NotHeldHere(
        `Could not open the conversation on ${HERE.this}: ${errorText(caught)}`,
      );
    }
    const session = heldSession(placed);
    if (!session) throw new NotHeldHere(`That task's conversation is not open on ${HERE.this}.`);
    return session;
  }

  private async events(
    placed: Placed,
    records: readonly PlacedEventRecord[],
    device: Device,
    contact: number,
  ): Promise<{ through: number; kept: number }> {
    if (device.contact !== contact) throw new DeviceOutOfReachError();
    if (
      !records.some((record) => record.seq > placed.through) &&
      !placed.replays?.some((report) => report.after <= placed.through)
    )
      return { through: placed.through, kept: placed.kept };
    const session = await this.live(placed);
    const replay = (discover?: boolean) => {
      if (device.contact !== contact) throw new DeviceOutOfReachError();
      return replayReports(session, placed, device, this.reach.log, discover);
    };
    // A repeated batch can have no new events but still owe the report at `through`.
    const pending = replay();
    if (pending) {
      await pending;
      await this.reach.settleSaid(placed);
    }
    const keptBefore = placed.kept;
    try {
      for (const record of records) {
        if (record.seq <= placed.through) continue;
        // A gap: the computer sends on from the number after `through`.
        if (record.seq !== placed.through + 1) break;
        await this.take(placed, session, record, replay);
      }
      if (!placed.released) this.reach.release(placed.deviceId);
    } finally {
      // Even if a later report cannot be read, a checkpoint the next batch can
      // acknowledge must be in every copy in reach before we leave this batch.
      if (placed.kept > keptBefore) await this.options.beforeKept?.();
    }
    return { through: placed.through, kept: placed.kept };
  }

  private async take(
    placed: Placed,
    session: PlacedSession,
    { event, seq }: PlacedEventRecord,
    replay: (discover?: boolean) => Promise<void> | undefined,
  ) {
    const type = event.type;
    // A log read must not stop a worker catching up on a running turn, but
    // its end cannot pass a report the home has not been able to discover.
    if (type === "turn_end" || type === "turn_ended" || type === "continuation_ended") {
      const pending = replay(true);
      if (pending) await pending;
    }
    // The computer's sign-ins must be current before the cut-off holds the turn here.
    if (metCutOff(event))
      await this.options.refreshSignIns?.(placed.deviceId).catch(() => undefined);
    if (type === "tool_start") placed.openCalls.add(event.callId);
    else if (type === "tool_end") {
      placed.openCalls.delete(event.callId);
      placed.endedCalls.add(event.callId);
    } else if (
      type === "turn_end" ||
      type === "turn_ended" ||
      type === "turn_failed" ||
      type === "continuation_ended"
    ) {
      placed.openCalls.clear();
      placed.endedCalls.clear();
      // A continuation still needs its final tail, even when its client exited.
      if (type !== "continuation_ended") placed.record.cancelLive();
    }
    await session.take(event);
    placed.through = seq;
    if (type === "turn_end" || type === "turn_ended") {
      placed.kept = seq;
      if (type === "turn_ended") placed.ended = seq;
      this.writeKept(placed);
    }
    if (type === "turn_ended" || type === "continuation_ended") this.reach.reopenIfOwed(placed);
    if (
      type === "request_started" ||
      type === "tool_start" ||
      type === "tool_end" ||
      type === "turn_end" ||
      type === "continuation_ended"
    )
      placed.record.duringTurn();
    const pending = replay();
    if (pending) await pending;
    await this.reach.settleSaid(placed);
  }

  /**
   * The task's conversation there closed for good or restarted: its taken
   * Secrets uses end unknown. Its uses stay named, so a report that arrives
   * later still finds them and changes nothing.
   */
  secretUsesGone(taskId: string, deviceId: string): void {
    this.secretUses.get(taskId)?.gone({ id: deviceId, label: this.reach.nameOf(deviceId) });
  }

  private writeKept(placed: Placed): void {
    try {
      placed.ledger.keepPlace(placed.kept, placed.ended);
    } catch (caught) {
      this.reach.log(`could not keep ${placed.task}'s place: ${errorText(caught)}`);
    }
  }
}
