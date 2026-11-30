import { describe, expect, it } from "vitest";
import {
  createSseDecoder,
  encodeNormalizedSseEvent,
  SseEventTooLargeError,
} from "../index.js";

describe("createSseDecoder", () => {
  it("parses a simple event", () => {
    const d = createSseDecoder();
    const msgs = d.push("data: hello\n\n");
    expect(msgs).toEqual([{ event: null, data: "hello", id: null }]);
  });

  it("handles CRLF and CR line endings", () => {
    const d = createSseDecoder();
    expect(d.push("data: a\r\n\r\n")).toEqual([{ event: null, data: "a", id: null }]);
    const d2 = createSseDecoder();
    expect(d2.push("data: b\r\r")).toEqual([{ event: null, data: "b", id: null }]);
  });

  it("handles CRLF split across chunks", () => {
    const d = createSseDecoder();
    expect(d.push("data: a\r")).toEqual([]);
    expect(d.push("\n\r\n")).toEqual([{ event: null, data: "a", id: null }]);
  });

  it("skips comment lines", () => {
    const d = createSseDecoder();
    const msgs = d.push(": OPENROUTER PROCESSING\n: ping\ndata: x\n\n");
    expect(msgs).toEqual([{ event: null, data: "x", id: null }]);
  });

  it("joins multi-line data with newline and strips one leading space", () => {
    const d = createSseDecoder();
    const msgs = d.push("data: one\ndata:  two\ndata:three\n\n");
    expect(msgs[0].data).toBe("one\n two\nthree");
  });

  it("captures event and id fields", () => {
    const d = createSseDecoder();
    const msgs = d.push("event: message_start\nid: 42\ndata: {}\n\n");
    expect(msgs[0]).toEqual({ event: "message_start", data: "{}", id: "42" });
  });

  it("drops events with no data lines", () => {
    const d = createSseDecoder();
    expect(d.push("event: x\n\n")).toEqual([]);
  });

  it("flushes final event without trailing blank line at end()", () => {
    const d = createSseDecoder();
    expect(d.push("data: tail")).toEqual([]);
    expect(d.end()).toEqual([{ event: null, data: "tail", id: null }]);
  });

  it("handles arbitrary chunk splits", () => {
    const whole = "data: one\n\ndata: two\ndata: three\r\n\r\n";
    for (const splitAt of [1, 5, 10, whole.length - 1]) {
      const d = createSseDecoder();
      const a = d.push(whole.slice(0, splitAt));
      const b = d.push(whole.slice(splitAt));
      const all = [...a, ...b, ...d.end()];
      expect(all.map((m) => m.data)).toEqual(["one", "two\nthree"]);
    }
  });

  it("throws SseEventTooLargeError for oversize events", () => {
    const d = createSseDecoder({ maxEventBytes: 16 });
    expect(() => d.push(`data: ${"x".repeat(100)}`)).toThrow(SseEventTooLargeError);
  });

  it("throws SseEventTooLargeError for oversize single line split across pushes", () => {
    const d = createSseDecoder({ maxEventBytes: 16 });
    expect(() => {
      d.push("data: xxxxxxxxx");
      d.push("yyyyyyyyyy");
    }).toThrow(SseEventTooLargeError);
  });

  it("does not throw for events within budget", () => {
    const d = createSseDecoder({ maxEventBytes: 1024 });
    expect(() => d.push(`data: ${"x".repeat(100)}\n\n`)).not.toThrow();
  });

  it("decodes a single huge push of many small events without error", () => {
    const d = createSseDecoder(); // default budget 256 KiB per event
    const one = `data: ${"x".repeat(100)}\n\n`;
    const count = 3000; // ~300 KiB total, each event tiny
    const msgs = d.push(one.repeat(count));
    expect(msgs).toHaveLength(count);
    expect(msgs[0].data).toBe("x".repeat(100));
  });

  it("still throws when one event within a huge push exceeds the budget", () => {
    const d = createSseDecoder({ maxEventBytes: 1024 });
    const big = `data: ${"x".repeat(2000)}\n\n`;
    expect(() => d.push(`data: ok\n\n${big}`)).toThrow(SseEventTooLargeError);
  });
});

describe("encodeNormalizedSseEvent", () => {
  it("encodes as data json with blank line", () => {
    expect(encodeNormalizedSseEvent({ type: "done", finishReason: "stop" })).toBe(
      'data: {"type":"done","finishReason":"stop"}\n\n',
    );
  });
});
