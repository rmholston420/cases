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
import type { RunOrchestrator, RunRecord } from "../slices/run/index.js";
import { QueueFullError, RunNotFoundError, RunRequestInvalidError } from "../slices/run/index.js";
import type { CreateRunRequestBody, RunRequestValidator } from "./run-wire.js";
import type { CreateRunCommand } from "../slices/run/index.js";

/** What the run routes need from the composition root. */
export interface RunRouteDeps {
  readonly orchestrator: RunOrchestrator;
  readonly validator: RunRequestValidator;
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

  return {
    drainExecutions: () =>
      // Await tracked executions, then the orchestrator's promotion chain
      // (a queued run is promoted from the releasing run's finally — one
      // microtask later than the execution's own resolution).
      Promise.all([...executing]).then(() => orchestrator.drain())
  };
}
