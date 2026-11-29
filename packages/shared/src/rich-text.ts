import { z } from "zod";
import { SafeLinkHrefSchema } from "./common.js";

/**
 * 严格的 Tiptap WYSIWYG 富文本 JSON 白名单校验（防 XSS / 原型污染 / 递归栈溢出 DOS）
 *
 * 安全顺序（落实 GPT §7.5）：
 * 1. 先对原始 unknown 输入执行非递归、有界的预检（字节数 <= 256 KiB、深度 <= 12、节点数 <= 2000、禁止原型污染键），
 *    在进入 Zod 递归白名单解析之前立即阻断超深/超大恶意输入，避免栈溢出或 CPU 耗尽。
 * 2. 预检通过后，再执行严格节点/标记/属性/URL 协议白名单递归校验。
 */

export const RICH_DOC_LIMITS = {
  MAX_DEPTH: 12,
  MAX_NODES: 2000,
  MAX_BYTES: 256 * 1024,
  MAX_TEXT_LENGTH: 32_768,
  MAX_RAW_KEYS_PER_OBJ: 32,
} as const;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const SafeCssColorSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, "Color must be a 6-digit hex value");

export const RichMarkSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("bold") }).strict(),
  z.object({ type: z.literal("italic") }).strict(),
  z.object({ type: z.literal("underline") }).strict(),
  z.object({ type: z.literal("strike") }).strict(),
  z.object({ type: z.literal("code") }).strict(),
  z
    .object({
      type: z.literal("highlight"),
      attrs: z.object({ color: SafeCssColorSchema.optional() }).strict().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("textStyle"),
      attrs: z.object({ color: SafeCssColorSchema.optional() }).strict().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("link"),
      attrs: z
        .object({
          href: SafeLinkHrefSchema,
          target: z.literal("_blank").optional(),
          rel: z.literal("noopener noreferrer").optional(),
        })
        .strict(),
    })
    .strict(),
]);
export type RichMark = z.infer<typeof RichMarkSchema>;

export interface RichNode {
  type:
    | "doc"
    | "paragraph"
    | "text"
    | "hardBreak"
    | "heading"
    | "bulletList"
    | "orderedList"
    | "listItem"
    | "blockquote"
    | "codeBlock"
    | "horizontalRule";
  text?: string;
  marks?: RichMark[];
  attrs?: Record<string, unknown>;
  content?: RichNode[];
}

/**
 * 迭代式有界预检：在调用任何递归解析或 JSON.stringify 之前，
 * 拦截超深嵌套、超多节点、超大字符串、原型污染键及循环引用。
 */
export function preflightRawRichDoc(
  input: unknown,
): { ok: true } | { ok: false; reason: string } {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, reason: "Rich document must be a JSON object" };
  }

  let nodeCount = 0;
  let estimatedBytes = 0;
  const seen = new Set<object>();
  const stack: Array<{ value: Record<string, unknown>; depth: number }> = [
    { value: input as Record<string, unknown>, depth: 1 },
  ];

  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    if (seen.has(value)) {
      return { ok: false, reason: "Rich document contains circular reference" };
    }
    seen.add(value);

    nodeCount += 1;
    if (nodeCount > RICH_DOC_LIMITS.MAX_NODES) {
      return {
        ok: false,
        reason: `Rich document exceeds max node count (${RICH_DOC_LIMITS.MAX_NODES})`,
      };
    }
    if (depth > RICH_DOC_LIMITS.MAX_DEPTH) {
      return {
        ok: false,
        reason: `Rich document exceeds max nesting depth (${RICH_DOC_LIMITS.MAX_DEPTH})`,
      };
    }

    const keys = Object.keys(value);
    if (keys.length > RICH_DOC_LIMITS.MAX_RAW_KEYS_PER_OBJ) {
      return { ok: false, reason: "Rich document node has too many keys" };
    }

    estimatedBytes += 2; // {}
    for (const k of keys) {
      if (FORBIDDEN_KEYS.has(k)) {
        return { ok: false, reason: `Forbidden key in rich document: ${k}` };
      }
      estimatedBytes += k.length + 4;
      const v = value[k];
      if (typeof v === "string") {
        if (v.length > RICH_DOC_LIMITS.MAX_TEXT_LENGTH) {
          return {
            ok: false,
            reason: `Rich document text exceeds max length (${RICH_DOC_LIMITS.MAX_TEXT_LENGTH})`,
          };
        }
        // Conservative UTF-8 upper bound (up to 3 bytes per UTF-16 code unit)
        estimatedBytes += v.length * 3 + 2;
      } else if (typeof v === "number" || typeof v === "boolean") {
        estimatedBytes += 16;
      } else if (v === null || v === undefined) {
        estimatedBytes += 4;
      } else if (k === "content") {
        if (!Array.isArray(v)) {
          return { ok: false, reason: "Node content must be an array" };
        }
        if (v.length > RICH_DOC_LIMITS.MAX_NODES) {
          return {
            ok: false,
            reason: `Rich document exceeds max node count (${RICH_DOC_LIMITS.MAX_NODES})`,
          };
        }
        for (let i = v.length - 1; i >= 0; i -= 1) {
          const child = v[i];
          if (
            child === null ||
            typeof child !== "object" ||
            Array.isArray(child)
          ) {
            return { ok: false, reason: "Node content child must be an object" };
          }
          stack.push({
            value: child as Record<string, unknown>,
            depth: depth + 1,
          });
        }
      } else if (k === "marks" || k === "attrs") {
        // Bounded check for small metadata structures (depth 2 max)
        const metaBytes = measureSmallMetadataBytes(v, 4);
        if (!metaBytes.ok) return metaBytes;
        estimatedBytes += metaBytes.bytes;
      } else {
        return { ok: false, reason: `Unexpected key in rich node: ${k}` };
      }

      if (estimatedBytes > RICH_DOC_LIMITS.MAX_BYTES * 3) {
        // Fast conservative abort before exact UTF-8 sizing
        return {
          ok: false,
          reason: `Rich document exceeds max size (${RICH_DOC_LIMITS.MAX_BYTES} bytes)`,
        };
      }
    }
  }

  // Safe to run exact UTF-8 byte length check now that structure is bounded and acyclic
  const exactBytes = new TextEncoder().encode(JSON.stringify(input)).byteLength;
  if (exactBytes > RICH_DOC_LIMITS.MAX_BYTES) {
    return {
      ok: false,
      reason: `Rich document exceeds max size (${RICH_DOC_LIMITS.MAX_BYTES} bytes)`,
    };
  }

  return { ok: true };
}

function measureSmallMetadataBytes(
  val: unknown,
  maxDepth: number,
): { ok: true; bytes: number } | { ok: false; reason: string } {
  let bytes = 0;
  let items = 0;
  const stack: Array<{ v: unknown; d: number }> = [{ v: val, d: 1 }];
  while (stack.length > 0) {
    const { v, d } = stack.pop()!;
    items += 1;
    if (d > maxDepth || items > 128) {
      return { ok: false, reason: "Rich node metadata exceeds allowed bounds" };
    }
    if (v === null || v === undefined) {
      bytes += 4;
    } else if (typeof v === "string") {
      if (v.length > 2048) {
        return { ok: false, reason: "Rich node attribute string too long" };
      }
      bytes += v.length * 3 + 2;
    } else if (typeof v === "number" || typeof v === "boolean") {
      bytes += 16;
    } else if (Array.isArray(v)) {
      if (v.length > 16) {
        return { ok: false, reason: "Rich node metadata array too large" };
      }
      for (const el of v) stack.push({ v: el, d: d + 1 });
    } else if (typeof v === "object") {
      const obj = v as Record<string, unknown>;
      const ks = Object.keys(obj);
      if (ks.length > 16) {
        return { ok: false, reason: "Rich node metadata object too large" };
      }
      for (const k of ks) {
        if (FORBIDDEN_KEYS.has(k)) {
          return { ok: false, reason: `Forbidden key in rich metadata: ${k}` };
        }
        bytes += k.length + 4;
        stack.push({ v: obj[k], d: d + 1 });
      }
    } else {
      return { ok: false, reason: "Unsupported metadata value type" };
    }
  }
  return { ok: true, bytes };
}

const RichNodeSchema: z.ZodType<RichNode> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z
      .object({
        type: z.literal("doc"),
        content: z.array(RichNodeSchema).default([]),
      })
      .strict(),
    z
      .object({
        type: z.literal("paragraph"),
        content: z.array(RichNodeSchema).optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal("text"),
        text: z.string().max(RICH_DOC_LIMITS.MAX_TEXT_LENGTH),
        marks: z.array(RichMarkSchema).max(8).optional(),
      })
      .strict(),
    z.object({ type: z.literal("hardBreak") }).strict(),
    z.object({ type: z.literal("horizontalRule") }).strict(),
    z
      .object({
        type: z.literal("heading"),
        attrs: z.object({ level: z.number().int().min(1).max(4) }).strict(),
        content: z.array(RichNodeSchema).optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal("bulletList"),
        content: z.array(RichNodeSchema).optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal("orderedList"),
        attrs: z
          .object({ start: z.number().int().min(1).max(1000).optional() })
          .strict()
          .optional(),
        content: z.array(RichNodeSchema).optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal("listItem"),
        content: z.array(RichNodeSchema).optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal("blockquote"),
        content: z.array(RichNodeSchema).optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal("codeBlock"),
        attrs: z
          .object({
            language: z
              .string()
              .regex(/^[a-zA-Z0-9_+#.-]{0,32}$/)
              .nullable()
              .optional(),
          })
          .strict()
          .optional(),
        content: z.array(RichNodeSchema).optional(),
      })
      .strict(),
  ]),
);

const StrictRichDocObjectSchema = z
  .object({
    type: z.literal("doc"),
    content: z.array(RichNodeSchema).default([]),
  })
  .strict();

/**
 * 入口先执行非递归有界预检（preflightRawRichDoc），失败直接拒收，
 * 绝不把未受限输入送入递归 Zod 解析器。
 */
export const RichDocJsonSchema: z.ZodType<
  z.infer<typeof StrictRichDocObjectSchema>
> = z.unknown().superRefine((raw, ctx) => {
  const pre = preflightRawRichDoc(raw);
  if (!pre.ok) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: pre.reason,
    });
    return;
  }
  const parsed = StrictRichDocObjectSchema.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      ctx.addIssue(issue);
    }
  }
}) as z.ZodType<z.infer<typeof StrictRichDocObjectSchema>>;

export type RichDocJson = z.infer<typeof StrictRichDocObjectSchema>;
