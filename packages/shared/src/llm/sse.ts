import { SSE_STREAM_LIMITS } from "../common.js";
import type { NormalizedSseEvent } from "../api.js";

export interface SseMessage {
  event: string | null;
  data: string;
  id: string | null;
}

export class SseEventTooLargeError extends Error {
  constructor(message?: string) {
    super(message ?? "SSE event exceeds maximum allowed size");
    this.name = "SseEventTooLargeError";
  }
}

const encoder = new TextEncoder();

function utf8Bytes(s: string): number {
  return encoder.encode(s).length;
}

export function createSseDecoder(opts?: { maxEventBytes?: number }): {
  push(chunk: string): SseMessage[];
  end(): SseMessage[];
} {
  const maxEventBytes = opts?.maxEventBytes ?? SSE_STREAM_LIMITS.MAX_EVENT_BYTES;
  // Chars guarantee a lower bound on bytes; only compute exact bytes when
  // the char count alone could plausibly exceed the limit.
  const charFastPath = Math.floor(maxEventBytes / 3);

  function checkSize(s: string): void {
    if (s.length > maxEventBytes) {
      throw new SseEventTooLargeError();
    }
    if (s.length > charFastPath && utf8Bytes(s) > maxEventBytes) {
      throw new SseEventTooLargeError();
    }
  }

  let lineBuffer = "";
  // True when the previous chunk ended with a lone `\r` (already a line
  // terminator); a single leading `\n` in the next chunk is then skipped
  // so a split `\r\n` pair does not produce a phantom blank line.
  let pendingCR = false;
  let dataLines: string[] = [];
  let dataBytes = 0;
  let eventType: string | null = null;
  let lastEventId: string | null = null;

  function dispatch(): SseMessage | null {
    const msg: SseMessage | null =
      dataLines.length > 0
        ? { event: eventType, data: dataLines.join("\n"), id: lastEventId }
        : null;
    dataLines = [];
    dataBytes = 0;
    eventType = null;
    return msg;
  }

  function processLine(line: string, out: SseMessage[]): void {
    if (line === "") {
      const msg = dispatch();
      if (msg) out.push(msg);
      return;
    }
    if (line.startsWith(":")) {
      return; // comment
    }
    const colon = line.indexOf(":");
    let field: string;
    let value: string;
    if (colon === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colon);
      value = line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
    }
    if (field === "data") {
      dataLines.push(value);
      dataBytes += value.length + 1;
      if (dataBytes > maxEventBytes) {
        // dataBytes is a char count; bytes are always >= chars.
        throw new SseEventTooLargeError();
      }
      if (
        dataBytes > charFastPath &&
        utf8Bytes(dataLines.join("\n")) > maxEventBytes
      ) {
        throw new SseEventTooLargeError();
      }
    } else if (field === "event") {
      eventType = value;
    } else if (field === "id") {
      lastEventId = value;
    }
  }

  function extractLines(chunk: string, final: boolean): string[] {
    let input = chunk;
    if (pendingCR) {
      if (input.startsWith("\n")) input = input.slice(1);
      pendingCR = false;
    }
    lineBuffer += input;
    const lines: string[] = [];
    let start = 0;
    let i = 0;
    while (i < lineBuffer.length) {
      const ch = lineBuffer[i];
      if (ch === "\n") {
        lines.push(lineBuffer.slice(start, i));
        start = i + 1;
        i = start;
      } else if (ch === "\r") {
        lines.push(lineBuffer.slice(start, i));
        if (i + 1 < lineBuffer.length && lineBuffer[i + 1] === "\n") {
          start = i + 2;
        } else {
          start = i + 1;
          if (i + 1 >= lineBuffer.length) pendingCR = true;
        }
        i = start;
      } else {
        i++;
      }
    }
    lineBuffer = lineBuffer.slice(start);
    if (final && lineBuffer.length > 0) {
      lines.push(lineBuffer);
      lineBuffer = "";
    }
    return lines;
  }

  function runLines(lines: string[]): SseMessage[] {
    const out: SseMessage[] = [];
    for (const line of lines) {
      checkSize(line);
      processLine(line, out);
    }
    checkSize(lineBuffer);
    return out;
  }

  return {
    push(chunk: string): SseMessage[] {
      if (!chunk) return [];
      return runLines(extractLines(chunk, false));
    },
    end(): SseMessage[] {
      const out = runLines(extractLines("", true));
      const msg = dispatch();
      if (msg) out.push(msg);
      return out;
    },
  };
}

export function encodeNormalizedSseEvent(ev: NormalizedSseEvent): string {
  return `data: ${JSON.stringify(ev)}\n\n`;
}
