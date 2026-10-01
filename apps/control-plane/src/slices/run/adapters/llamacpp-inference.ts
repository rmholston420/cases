/**
 * Llama.cpp OpenAI-compatible inference adapter (ADR-0006).
 *
 * The only network egress point for model calls (S2 execution lane).
 * Implements the run slice's InferencePort against llama.cpp's
 * OpenAI-compatible endpoints: GET /v1/models (probe, idempotent,
 * retried once) and POST /v1/chat/completions (streaming, never
 * retried automatically).
 *
 * Invariants:
 * - Base URL must be loopback; validated at construction, not per call.
 * - `reasoning_content` is stripped from every frame. It is neither
 *   forwarded, logged, nor stored.
 * - Timeouts: connect 5s (first byte), stream idle 60s (between
 *   frames), overall ceiling 120s (ADR-0006 hard ceiling in code).
 * - Cancellation: the caller's AbortSignal aborts the in-flight fetch.
 *
 * Telemetry (spec §Observability, G4c3a): the adapter emits the
 * `cases.inference.discover` / `.connect` / `.stream` spans and the
 * inference-lane metrics (TTFT, TPS, input/output token totals, stream
 * errors). It takes the run slice's local structural `RunTelemetry` port
 * (NOOP by default, so the existing single-arg construction in tests is
 * unchanged) — the concrete OTel surface is passed at the composition root.
 * The constructor MUST run after `observability.start()` (see composition.ts)
 * so the meter scope binds to the live global provider, not a no-op proxy.
 */
import type {
  InferenceFrame,
  InferencePort,
  InferenceRequest,
  InferenceResult
} from "../ports/inference.js";
import { InferenceError } from "../domain/errors.js";
import {
  NOOP_TELEMETRY,
  type RunTelemetry,
  type TelemetryCounter,
  type TelemetryHistogram,
  type TelemetrySpan
} from "../ports/telemetry.js";

/** Hard ceiling for a whole stream, ms (ADR-0006). */
const OVERALL_STREAM_CEILING_MS = 120_000;

function requireLoopbackBaseURL(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`inference base URL is not a valid URL: ${raw}`);
  }
  const host = url.hostname.toLowerCase();
  const loopback =
    host === "127.0.0.1" ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "[::]" ||
    host === "::1" ||
    host === "localhost";
  if (!loopback) {
    throw new Error(`inference base URL must be loopback (ADR-0006): ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`inference base URL must be http(s): ${raw}`);
  }
  return url.toString().replace(/\/$/, "");
}

/**
 * The llama.cpp adapter. Constructed once in bootstrap with the base URL
 * from the persisted ports manifest + config (never hardcoded in
 * domain/application code).
 */
export class LlamaCppInferenceAdapter implements InferencePort {
  private readonly baseUrl: string;
  private readonly telemetry: RunTelemetry;
  /**
   * Inference-lane instruments (G4c3a). Created at construction — which in
   * the composition root happens AFTER `observability.start()` (spec
   * §Observability: OTel initializes before instrumented modules are built)
   * — so the meter scope is bound to the live global provider, not a no-op
   * proxy. NOOP when unwired (tests).
   */
  private readonly ttft: TelemetryHistogram;
  private readonly tps: TelemetryHistogram;
  private readonly inputTokens: TelemetryCounter;
  private readonly outputTokens: TelemetryCounter;
  private readonly streamErrors: TelemetryCounter;

  constructor(baseUrl: string, telemetry: RunTelemetry = NOOP_TELEMETRY) {
    this.baseUrl = requireLoopbackBaseURL(baseUrl);
    this.telemetry = telemetry;
    const meter = telemetry.meter;
    this.ttft = meter.histogram("cases_inference_time_to_first_token_seconds", { unit: "s" });
    this.tps = meter.histogram("cases_inference_tokens_per_second", { unit: "token/s" });
    this.inputTokens = meter.counter("cases_inference_input_tokens_total", { unit: "token" });
    this.outputTokens = meter.counter("cases_inference_output_tokens_total", { unit: "token" });
    this.streamErrors = meter.counter("cases_inference_stream_errors_total", { unit: "error" });
  }

  /**
   * Readiness probe: GET /v1/models (idempotent; retried once).
   * The `cases.inference.discover` span (spec §Spans).
   */
  async ping(): Promise<boolean> {
    return this.telemetry.tracer.runInSpan(
      "cases.inference.discover",
      { "cases.model.server": this.baseUrl },
      () => this.pingLane()
    ) as Promise<boolean>;
  }

  private async pingLane(): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await fetch(`${this.baseUrl}/v1/models`, {
          method: "GET",
          signal: AbortSignal.timeout(5000)
        });
        if (res.ok) {
          await res.body?.cancel();
          return true;
        }
        return false;
      } catch {
        if (attempt === 1) {
          return false;
        }
      }
    }
    return false;
  }

  /**
   * Stream a chat completion. Frames: content deltas (reasoning
   * stripped), a trailing usage frame, then resolution. Throws
   * InferenceError with the port's error taxonomy on failure.
   *
   * The whole stream is the `cases.inference.stream` span (spec §Spans);
   * the connect phase is a nested `cases.inference.connect` span. TTFT is
   * measured from the start of the stream to the first content frame; TPS
   * is output tokens over the whole stream duration. `performance.now()`
   * (not the ClockPort) is used here: this is a real-time framework
   * component that already drives `setTimeout`/`AbortSignal.timeout`, and
   * OTel histograms want high-resolution wall time — the ClockPort invariant
   * governs run-level domain bookkeeping, not adapter timing.
   */
  async stream(
    request: InferenceRequest,
    onFrame: (frame: InferenceFrame) => void,
    signal: AbortSignal
  ): Promise<InferenceResult> {
    return this.telemetry.tracer.runInSpan(
      "cases.inference.stream",
      {
        "cases.model.id": request.model,
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": request.model
      },
      (span) => this.streamLane(request, onFrame, signal, span)
    ) as Promise<InferenceResult>;
  }

  private async streamLane(
    request: InferenceRequest,
    onFrame: (frame: InferenceFrame) => void,
    signal: AbortSignal,
    span: TelemetrySpan
  ): Promise<InferenceResult> {
    const streamStart = performance.now();
    const overallMs = Math.min(
      request.connectTimeoutMs + request.streamIdleTimeoutMs,
      OVERALL_STREAM_CEILING_MS
    );
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    if (signal.aborted) {
      controller.abort(signal.reason);
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    let idleTimeoutFired = false;
    let overallFired = false;
    const overall = setTimeout(() => {
      overallFired = true;
      controller.abort();
    }, overallMs);
    try {
      // Connect phase ONLY: the connect budget expires when the response
      // headers arrive. undici keeps the response body tied to the fetch
      // signal for the entire stream, so an unexpired connect timeout
      // (the old AbortSignal.timeout) would abort a healthy stream N ms
      // after the request — any run streaming longer than the budget
      // failed spuriously with "connect timeout". After the headers, the
      // idle timer and the overall ceiling own the failure modes.
      const connectController = new AbortController();
      const connectTimer = setTimeout(() => connectController.abort(), request.connectTimeoutMs);
      let res: Response;
      try {
        // cases.inference.connect (spec §Spans) — the connect phase.
        res = (await this.telemetry.tracer.runInSpan(
          "cases.inference.connect",
          { "cases.model.id": request.model },
          () =>
            this.postChatCompletion(
              request,
              AbortSignal.any([controller.signal, connectController.signal])
            )
        )) as Response;
      } catch (error) {
        if (error instanceof InferenceError) {
          // e.g. model-unavailable (non-2xx) — a stream error.
          this.failStream(span, request, error);
        }
        if (controller.signal.aborted) {
          // Caller-initiated cancellation during connect.
          throw signal.reason ?? controller.signal.reason ?? error;
        }
        this.failStream(
          span,
          request,
          new InferenceError(
            "connect-timeout",
            `inference connect timeout after ${request.connectTimeoutMs}ms`
          )
        );
      } finally {
        clearTimeout(connectTimer);
      }
      if (!res.body) {
        this.failStream(
          span,
          request,
          new InferenceError("stream-error", "inference response has no body")
        );
      }

      let finishReason: InferenceResult["finishReason"] = "stop";
      let usageTokens = 0;
      let promptTokens = 0;
      const chunks: string[] = [];
      let firstContentAt: number | null = null;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      const resetIdle = () => {
        if (idleTimer !== null) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          idleTimeoutFired = true;
          controller.abort();
        }, request.streamIdleTimeoutMs);
      };
      resetIdle();

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep: number;
        while ((sep = buffer.indexOf("\n\n")) !== -1) {
          const rawEvent = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          this.handleSSEBlock(
            rawEvent,
            (frame) => {
              resetIdle();
              if (frame.kind === "content") {
                if (firstContentAt === null) {
                  firstContentAt = performance.now();
                }
                chunks.push(frame.text);
              } else if (frame.kind === "usage") {
                usageTokens = frame.tokens;
              }
              onFrame(frame);
            },
            (reason) => {
              finishReason = reason;
            },
            (prompt) => {
              promptTokens = prompt;
            }
          );
        }
      }
      if (idleTimer !== null) clearTimeout(idleTimer);

      // Inference-lane metrics (spec §Metrics).
      if (firstContentAt !== null) {
        this.ttft.record((firstContentAt - streamStart) / 1000, {
          "cases.model.id": request.model
        });
      }
      const streamSeconds = (performance.now() - streamStart) / 1000;
      if (usageTokens > 0 && streamSeconds > 0) {
        this.tps.record(usageTokens / streamSeconds, { "cases.model.id": request.model });
      }
      if (usageTokens > 0) {
        this.outputTokens.add(usageTokens, { "cases.model.id": request.model });
        span.setAttribute("gen_ai.usage.output_tokens", usageTokens);
      }
      if (promptTokens > 0) {
        this.inputTokens.add(promptTokens, { "cases.model.id": request.model });
        span.setAttribute("gen_ai.usage.input_tokens", promptTokens);
      }

      return {
        finishReason,
        fullText: chunks.join(""),
        tokensUsed: usageTokens
      };
    } catch (error) {
      if (controller.signal.aborted) {
        if (idleTimeoutFired) {
          this.failStream(
            span,
            request,
            new InferenceError(
              "stream-idle-timeout",
              `inference stream idle timeout after ${request.streamIdleTimeoutMs}ms`
            )
          );
        }
        if (overallFired) {
          this.failStream(
            span,
            request,
            new InferenceError(
              "stream-idle-timeout",
              `inference stream exceeded ${OVERALL_STREAM_CEILING_MS}ms overall ceiling`
            )
          );
        }
        if (!signal.aborted) {
          // Neither caller cancellation nor a timer fired: this is the
          // connect timeout (AbortSignal.timeout in postChatCompletion).
          this.failStream(
            span,
            request,
            new InferenceError(
              "connect-timeout",
              `inference connect timeout after ${request.connectTimeoutMs}ms`
            )
          );
        }
        // Caller-initiated cancellation: NOT a stream error — rethrow as an
        // abort so the orchestrator's cancellation path wins (spec
        // §Cancellation). No streamErrors increment, no span error.
        throw signal.reason ?? controller.signal.reason ?? error;
      }
      this.failStream(span, request, this.translateError(error, request));
    } finally {
      clearTimeout(overall);
      signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Record a stream error on the span + increment the stream-error counter,
   * then throw. `never`-returning: a call site that reaches here always
   * re-throws, so the branch terminates (caller cancellation is the one
   * path that does NOT go through here).
   */
  private failStream(span: TelemetrySpan, request: InferenceRequest, error: InferenceError): never {
    span.recordError(error);
    this.streamErrors.add(1, {
      "cases.model.id": request.model,
      "cases.inference.error": error.code
    });
    throw error;
  }

  private async postChatCompletion(
    request: InferenceRequest,
    signal: AbortSignal
  ): Promise<Response> {
    const res = await fetch(`${this.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: request.model,
        stream: true,
        stream_options: { include_usage: true },
        temperature: request.temperature,
        max_tokens: request.maxOutputTokens,
        messages: [{ role: "user", content: request.userPrompt }]
      }),
      signal
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (res.status === 404 || res.status === 400) {
        throw new InferenceError(
          "model-unavailable",
          `inference rejected model (HTTP ${res.status}): ${truncate(body)}`
        );
      }
      throw new InferenceError("stream-error", `inference HTTP ${res.status}: ${truncate(body)}`);
    }
    return res;
  }

  /**
   * Parse one SSE block (data: lines) into port frames. `onPromptTokens`
   * surfaces the usage frame's `prompt_tokens` for the input-token counter —
   * an adapter-internal telemetry concern, so it is NOT added to the public
   * `InferenceFrame` (the port contract stays unchanged).
   */
  private handleSSEBlock(
    rawBlock: string,
    emit: (frame: InferenceFrame) => void,
    onFinish: (reason: "stop" | "length" | "error") => void,
    onPromptTokens: (tokens: number) => void
  ): void {
    for (const line of rawBlock.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === "" || payload === "[DONE]") continue;
      let json: unknown;
      try {
        json = JSON.parse(payload);
      } catch {
        continue; // non-JSON keep-alive noise; the idle timer bounds it
      }
      const obj = json as Record<string, unknown>;
      const usage = obj["usage"] as
        { readonly completion_tokens?: number; readonly prompt_tokens?: number } | undefined;
      if (usage !== undefined && typeof usage.completion_tokens === "number") {
        emit({ kind: "usage", tokens: usage.completion_tokens });
        if (typeof usage.prompt_tokens === "number") {
          onPromptTokens(usage.prompt_tokens);
        }
      }
      const choice = (
        obj["choices"] as
          | { readonly finish_reason?: string; readonly delta?: Record<string, unknown> }[]
          | undefined
      )?.[0];
      if (choice === undefined) continue;
      const delta = choice.delta ?? {};
      // Invariant (ADR-0006): reasoning_content is stripped — never
      // forwarded, logged, or stored.
      const content = delta["content"];
      if (typeof content === "string" && content.length > 0) {
        emit({ kind: "content", text: content });
      }
      if (choice.finish_reason === "stop" || choice.finish_reason === "length") {
        onFinish(choice.finish_reason);
      } else if (choice.finish_reason === "error") {
        onFinish("error");
      }
    }
  }

  private translateError(error: unknown, request: InferenceRequest): InferenceError {
    if (error instanceof InferenceError) {
      return error;
    }
    const isTimeout = error instanceof DOMException && error.name === "TimeoutError";
    if (isTimeout) {
      return new InferenceError(
        "connect-timeout",
        `inference connect timeout after ${request.connectTimeoutMs}ms`
      );
    }
    return new InferenceError(
      "stream-error",
      `inference stream failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function truncate(text: string, max = 200): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
