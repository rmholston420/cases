import { describe, expect, it } from "vitest";
import { RunRequestValidator } from "../../src/bootstrap/run-wire.js";

const validator = new RunRequestValidator();

function validBody() {
  return {
    messages: [{ id: "m1", role: "user", content: "hello" }]
  };
}

describe("RunRequestValidator", () => {
  it("accepts a minimal valid request", () => {
    const result = validator.validate(validBody());
    expect(result).toEqual({
      ok: true,
      value: validBody()
    });
  });

  it("accepts configuration and threadId", () => {
    const body = {
      threadId: "t1",
      messages: [{ id: "m1", role: "user", content: "hi" }],
      configuration: { model: "qwen", temperature: 0.5, maxOutputTokens: 100 }
    };
    expect(validator.validate(body)).toMatchObject({ ok: true });
  });

  it("rejects a missing messages array", () => {
    const result = validator.validate({});
    if (result.ok) throw new Error("expected failure");
    expect(result.errors.length).toBeGreaterThanOrEqual(1);
    expect(result.errors[0]?.path).toBe("$.messages");
  });

  it("rejects more than one message (Slice 1 bound)", () => {
    const body = {
      messages: [
        { id: "m1", role: "user", content: "a" },
        { id: "m2", role: "user", content: "b" }
      ]
    };
    const result = validator.validate(body);
    if (result.ok) throw new Error("expected failure");
    expect(result.errors.some((e) => e.path === "$.messages")).toBe(true);
  });

  it("rejects a non-user role", () => {
    const body = {
      messages: [{ id: "m1", role: "assistant", content: "hi" }]
    };
    const result = validator.validate(body);
    if (result.ok) throw new Error("expected failure");
    expect(result.errors.some((e) => e.path === "$.messages[0].role")).toBe(true);
  });

  it("rejects unknown top-level properties (strict)", () => {
    const body = { ...validBody(), surprise: true };
    const result = validator.validate(body);
    if (result.ok) throw new Error("expected failure");
    expect(result.errors.some((e) => e.path === "$.surprise")).toBe(true);
  });

  it("rejects out-of-range temperature", () => {
    const body = {
      ...validBody(),
      configuration: { temperature: 3 }
    };
    const result = validator.validate(body);
    if (result.ok) throw new Error("expected failure");
    expect(result.errors.some((e) => e.path === "$.configuration.temperature")).toBe(true);
  });

  it("rejects non-object payloads", () => {
    for (const payload of [null, "text", 42, ["m"], undefined]) {
      const result = validator.validate(payload);
      if (result.ok) throw new Error(`expected failure for ${String(payload)}`);
      expect(result.errors.length).toBeGreaterThanOrEqual(1);
    }
  });

  it("collects all errors in one pass", () => {
    const body = {
      messages: [{ id: "m1", role: "assistant", content: "" }]
    };
    const result = validator.validate(body);
    if (result.ok) throw new Error("expected failure");
    expect(result.errors.length).toBeGreaterThanOrEqual(2);
  });
});
