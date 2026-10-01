/**
 * Run endpoints (Slice 1, spec §API + §Backend sequence).
 *
 *   POST /api/v1/runs             → create (202 {run, queued} | 403 | 422 | 429)
 *   GET  /api/v1/runs             → list (200 RunRecord[], most recent first)
 *   GET  /api/v1/runs/:runId      → read (200 RunRecord | 404)
 *
 * Driving-side concern: maps wire validation results and domain errors onto
 * the OpenAPI-declared status codes (openapi.ts is the contract). An
 * immediately-admitted run is executed through the same tracked-promise
 * discipline as queued promotion — never fire-and-forget.
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import type { EventJournalPort } from "@cases/event-journal";
import type { PolicyPort } from "../slices/foundation/index.js";
import type { RunOrchestrator, RunRecord } from "../slices/run/index.js";
import {
  PolicyDeniedError,
  QueueFullError,
  RunDomainError,
  RunNotFoundError,
  RunRequestInvalidError
} from "../slices/run/index.js";
import type { CreateRunRequestBody, RunRequestValidator } from "./run-wire.js";
import type { CreateRunCommand } from "../slices/run/index.js";
import { isTerminalEventType, mapToAgUiFrame } from "./agui-frames.js";
import type { SseTelemetry } from "./sse-telemetry.js";
import type { TelemetrySpan } from "@cases/observability";

/** What the run routes need from the composition root. */
export interface RunRouteDeps {
  readonly orchestrator: RunOrchestrator;
  readonly validator: RunRequestValidator;
  /** Durable journal: SSE replay source (spec §Replay). */
  readonly journal: EventJournalPort;
  /** S5 policy authority: cancel authorizes `run.cancel` (fail-closed). */
  readonly policy: PolicyPort;
  /**
   * G4c3d (spec §Observability): SSE-lane telemetry. Opens a
   * `cases.stream.publish` span + the `cases_sse_*` metrics for each stream.
   * Inert (NOOP) when absent — shell/unit paths leave it undefined.
   */
  readonly sseTelemetry?: SseTelemetry;
  /** Spec request defaults (Request defaults): model, temperature. */
  readonly defaultModel: string;
  readonly defaultTemperature: number;
  readonly defaultMaxOutputTokens: number;
  readonly hardMaxOutputTokens: number;
}

/** Map a wire body onto the orchestrator command (defaults + caps). */
function toCommand(body: CreateRunRequestBody, deps: RunRouteDeps): CreateRunCommand {
  const message = body.messages[0];
  if (message === undefined) {
    // Unreachable: the wire schema requires minItems 1, but be explicit.
    throw new RunRequestInvalidError("messages[0] is missing");
  }
  const config = body.configuration ?? {};
  return {
    threadId: body.threadId ?? null,
    userPrompt: message.content,
    model: config.model ?? deps.defaultModel,
    temperature: config.temperature ?? deps.defaultTemperature,
    maxOutputTokens: Math.min(
      config.maxOutputTokens ?? deps.defaultMaxOutputTokens,
      deps.hardMaxOutputTokens
    )
  };
}

/** Inert span used when no SSE telemetry is wired (shell / unit paths). */
const NOOP_PUBLISH_SPAN: TelemetrySpan = {
  setAttribute: () => undefined,
  recordError: () => undefined,
  end: () => undefined
};

function sendProblem(
  reply: FastifyReply,
  status: number,
  title: string,
  detail: string,
  errors?: readonly { path: string; message: string }[]
): void {
  reply
    .code(status)
    .header("content-type", "application/problem+json; charset=utf-8")
    .send({
      type: "about:blank",
      title,
      status,
      detail,
      instance: reply.request.url,
      ...(errors !== undefined ? { errors } : {})
    });
}

export interface RunRoutesHandle {
  /** Await all tracked run executions (shutdown/drain hook). */
  drainExecutions(): Promise<void>;
}

export async function registerRunRoutes(
  app: FastifyInstance,
  deps: RunRouteDeps
): Promise<RunRoutesHandle> {
  const { orchestrator } = deps;
  // Executions tracked for deterministic shutdown (mirrors promotion).
  const executing = new Set<Promise<void>>();

  app.post("/api/v1/runs", async (req, reply) => {
    const validation = deps.validator.validate(req.body);
    if (!validation.ok) {
      sendProblem(
        reply,
        422,
        "Unprocessable Content",
        "Request body failed schema validation.",
        validation.errors
      );
      return;
    }

    const command = toCommand(validation.value, deps);
    let result;
    try {
      result = await orchestrator.createRun(command);
    } catch (err) {
      if (err instanceof QueueFullError) {
        sendProblem(reply, 429, "Too Many Requests", "The admission queue is full.");
        return;
      }
      throw err;
    }

    if (result.status === "denied") {
      sendProblem(reply, 403, "Forbidden", result.reason);
      return;
    }

    if (!result.queued) {
      // Immediately admitted: start the execution lane. The orchestrator's
      // release/finally promotes the next queued run.
      const execution = orchestrator.executeRun(result.run.id).then(
        () => undefined,
        (err: unknown) => {
          // Terminal failures are journaled as run.failed by the
          // orchestrator; anything escaping here is a control-plane bug —
          // log and keep the process alive.
          app.log.error({ err }, `run ${result.run.id} execution escaped`);
        }
      );
      executing.add(execution);
      void execution.finally(() => executing.delete(execution));
    }

    reply.code(202).send({
      run: orchestrator.getRunRecord(result.run.id) satisfies RunRecord,
      queued: result.queued
    });
  });

  app.get("/api/v1/runs", async (_req, reply) => {
    reply.send(orchestrator.listRuns());
  });

  app.get("/api/v1/runs/:runId", async (req, reply) => {
    const { runId } = req.params as { runId: string };
    let record: RunRecord;
    try {
      record = orchestrator.getRunRecord(runId);
    } catch (err) {
      if (err instanceof RunNotFoundError) {
        sendProblem(reply, 404, "Not Found", `run ${runId} does not exist`);
        return;
      }
      throw err;
    }
    reply.send(record);
  });

  app.get("/api/v1/runs/:runId/events", async (req, reply) => {
    const { runId } = req.params as { runId: string };

    try {
      orchestrator.getRunRecord(runId);
    } catch (err) {
      if (err instanceof RunNotFoundError) {
        sendProblem(reply, 404, "Not Found", `run ${runId} does not exist`);
        return;
      }
      throw err;
    }

    const lastEventIdHeader = req.headers["last-event-id"];
    let afterSequence = 0;
    if (lastEventIdHeader !== undefined) {
      afterSequence = Number(lastEventIdHeader);
      if (!Number.isInteger(afterSequence) || afterSequence < 0) {
        sendProblem(
          reply,
          400,
          "Bad Request",
          `Last-Event-ID must be a non-negative integer, got "${lastEventIdHeader}"`
        );
        return;
      }
      const end = await deps.journal.lastSequence(runId);
      if (afterSequence > end) {
        sendProblem(
          reply,
          416,
          "Range Not Satisfiable",
          `replay position ${afterSequence} is beyond the stored end ${end}`
        );
        return;
      }
    }

    // G4c3d (spec §Observability): open the cases.stream.publish span + the
    // SSE gauges. `afterSequence > 0` means the client supplied a Last-Event-ID
    // → this is a reconnection (spec §Replay), so the reconnect counter fires.
    const sse = deps.sseTelemetry;
    const publishSpan = sse?.publish() ?? NOOP_PUBLISH_SPAN;
    if (sse !== undefined) {
      sse.connectionOpen(runId, afterSequence > 0);
    }

    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no"
    });
    let framesSent = 0;
    const send = (id: number | null, event: string, data: string): void => {
      // id-less frames (ADR-0013 derived frames) carry no `id:` line —
      // the client's Last-Event-ID must not advance past them.
      reply.raw.write(
        id !== null
          ? `id: ${id}\nevent: ${event}\ndata: ${data}\n\n`
          : `event: ${event}\ndata: ${data}\n\n`
      );
      framesSent += 1;
    };
    const heartbeat = setInterval(() => {
      reply.raw.write(": heartbeat\n\n");
    }, 15_000);

    let tailTimer: NodeJS.Timeout | undefined;
    let closed = false;
    let terminalSeen = false;

    const closeStream = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearInterval(tailTimer);
      if (sse !== undefined) {
        // G4c3d: close the cases.stream.publish span + decrement the gauge.
        // The stream ended because the terminal event was seen (completed) or
        // the client disconnected first (disconnected).
        sse.connectionClose(
          publishSpan,
          runId,
          terminalSeen ? "completed" : "disconnected",
          framesSent
        );
      }
      if (reply.raw.writable) reply.raw.end();
    };

    // Spec §Cancellation: a browser disconnect follows the disconnect
    // mandate — Slice 1 defaults to `cancel`. Only fires while the run
    // is still active (a normal stream end after the terminal event
    // never cancels; cancelling a terminal run is a no-op anyway).
    const onDisconnect = (): void => {
      closeStream();
      if (terminalSeen) return;
      void cancelRun(runId).catch((err: unknown) => {
        // Terminal runs reject cancellation (idempotent no-op); log only.
        app.log.warn({ err, runId }, "disconnect mandate: cancel failed");
      });
    };
    reply.hijack();

    let lastSent = afterSequence;
    // ADR-0013: last reasoning flag observed per assistant message. The
    // message-completed event carries no flag itself; the route tracks it
    // from the content-appended events of the same stream (replay-safe:
    // both content and completion are durable events).
    const reasoningByMessage = new Map<string, boolean>();

    const sendEvent = async (): Promise<boolean> => {
      const events = await deps.journal.read(runId, lastSent);
      for (const stored of events) {
        // Guard against concurrent writers: replay only strictly newer
        // events (never duplicate an event id, spec §Replay).
        if (stored.sequence <= lastSent) continue;
        if (stored.type === "cases.message.content-appended.v1") {
          const payload = stored.data as { messageId: string; reasoningActive?: boolean };
          reasoningByMessage.set(payload.messageId, payload.reasoningActive === true);
        }
        const reasoning =
          stored.type === "cases.message.completed.v1"
            ? (reasoningByMessage.get((stored.data as { messageId: string }).messageId) ?? false)
            : false;
        for (const frame of mapToAgUiFrame(stored, true, reasoning)) {
          send(frame.id, frame.event, frame.data);
        }
        lastSent = stored.sequence;
        if (isTerminalEventType(stored.type)) {
          terminalSeen = true;
          return true;
        }
      }
      return false;
    };

    const tail = async (): Promise<void> => {
      const tick = setInterval(() => {
        void (async () => {
          try {
            if (await sendEvent()) closeStream();
          } catch (err) {
            app.log.error({ err }, `sse tail failed for run ${runId}`);
            closeStream();
          }
        })();
      }, 250);
      tailTimer = tick;
    };

    try {
      const terminal = await sendEvent();
      if (terminal) {
        closeStream();
      } else {
        // Run is still active: transition to live tailing (spec §Replay).
        void tail();
      }
    } catch (err) {
      app.log.error({ err }, `sse replay failed for run ${runId}`);
      closeStream();
    }

    req.raw.on("close", onDisconnect);
  });

  /**
   * POST /api/v1/runs/:runId/cancel. Spec §Cancellation: authorize
   * `run.cancel` (fail-closed), signal the abort controller, idempotent.
   */
  const cancelRun = async (runId: string): Promise<void> => {
    const decision = await deps.policy.evaluate({
      capability: "run.cancel",
      action: `cancel run=${runId}`,
      runId
    });
    if (decision.status === "deny") {
      throw new PolicyDeniedError("run.cancel", decision.reason);
    }
    await orchestrator.cancelRun(runId);
  };

  app.post("/api/v1/runs/:runId/cancel", async (req, reply) => {
    const { runId } = req.params as { runId: string };

    try {
      orchestrator.getRunRecord(runId);
    } catch (err) {
      if (err instanceof RunNotFoundError) {
        sendProblem(reply, 404, "Not Found", `run ${runId} does not exist`);
        return;
      }
      throw err;
    }

    try {
      await cancelRun(runId);
    } catch (err) {
      if (err instanceof PolicyDeniedError) {
        sendProblem(reply, 403, "Forbidden", err.message);
        return;
      }
      if (err instanceof RunDomainError) {
        sendProblem(reply, 409, "Conflict", `run ${runId} cannot be cancelled: ${err.message}`);
        return;
      }
      throw err;
    }

    reply.code(202).send({ run: orchestrator.getRunRecord(runId) satisfies RunRecord });
  });

  return {
    drainExecutions: () =>
      // Await tracked executions, then the orchestrator's promotion chain
      // (a queued run is promoted from the releasing run's finally — one
      // microtask later than the execution's own resolution).
      Promise.all([...executing]).then(() => orchestrator.drain())
  };
}
