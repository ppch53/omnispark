import { Worker } from "node:worker_threads";
import type { DocumentExtractor } from "../deps.js";

const EXTRACT_TIMEOUT_MS = 5000;

/** Runs extraction in a memory-limited worker thread; hard 5 s timeout. */
export function createWorkerExtractor(workerPath?: URL): DocumentExtractor {
  const path = workerPath ?? new URL("./extract-worker.mjs", import.meta.url);
  return {
    extract(input: { mime: string; bytes: Uint8Array }): Promise<string> {
      return new Promise((resolve, reject) => {
        const worker = new Worker(path, {
          resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 },
        });
        const timer = setTimeout(() => {
          void worker.terminate();
          reject(new Error("extraction_timeout"));
        }, EXTRACT_TIMEOUT_MS);
        timer.unref?.();
        worker.once("message", (msg: { ok: boolean; text?: string; error?: string }) => {
          clearTimeout(timer);
          void worker.terminate();
          if (msg.ok) resolve(msg.text ?? "");
          else reject(new Error(msg.error ?? "extraction_failed"));
        });
        worker.once("error", (err) => {
          clearTimeout(timer);
          void worker.terminate();
          reject(err);
        });
        const copy = input.bytes.slice().buffer;
        worker.postMessage({ mime: input.mime, bytes: copy }, [copy]);
      });
    },
  };
}
