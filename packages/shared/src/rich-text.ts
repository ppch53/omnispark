import { z } from "zod";
import { SafeLinkHrefSchema } from "./common.js";

/**
 * 严格的 Tiptap WYSIWYG 富文本 JSON 白名单校验（防 XSS / 原型污染 / 超深超大数据 DOS）
 * - 允许节点：doc, paragraph, text, hardBreak, heading(1..4), bulletList, orderedList, listItem, blockquote, codeBlock, horizontalRule
 * - 允许标记：bold, italic, underline, strike, code, highlight(严格色值), textStyle(严格色值), link(严格 https/http/mailto)
 * - 结构限额：最大嵌套深度 <= 12，最大节点数 <= 2000，序列化体积 <= 256 KiB
 */

export const RICH_DOC_LIMITS = {
  MAX_DEPTH: 12,
  MAX_NODES: 2000,
  MAX_BYTES: 256 * 1024,
  MAX_TEXT_LENGTH: 32_768,
} as const;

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

function inspectTreeLimits(root: RichNode): { ok: true } | { ok: false; reason: string } {
  let nodeCount = 0;
  const stack: Array<{ node: RichNode; depth: number }> = [{ node: root, depth: 1 }];

  while (stack.length > 0) {
    const item = stack.pop()!;
    nodeCount += 1;
    if (nodeCount > RICH_DOC_LIMITS.MAX_NODES) {
      return { ok: false, reason: `Rich document exceeds max node count (${RICH_DOC_LIMITS.MAX_NODES})` };
    }
    if (item.depth > RICH_DOC_LIMITS.MAX_DEPTH) {
      return { ok: false, reason: `Rich document exceeds max nesting depth (${RICH_DOC_LIMITS.MAX_DEPTH})` };
    }
    if (item.node.content) {
      for (const child of item.node.content) {
        stack.push({ node: child, depth: item.depth + 1 });
      }
    }
  }
  return { ok: true };
}

export const RichDocJsonSchema = z
  .object({
    type: z.literal("doc"),
    content: z.array(RichNodeSchema).default([]),
  })
  .strict()
  .superRefine((doc, ctx) => {
    const serializedBytes = new TextEncoder().encode(JSON.stringify(doc)).byteLength;
    if (serializedBytes > RICH_DOC_LIMITS.MAX_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Rich document exceeds max size (${RICH_DOC_LIMITS.MAX_BYTES} bytes)`,
      });
      return;
    }
    const limits = inspectTreeLimits(doc);
    if (!limits.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: limits.reason,
      });
    }
  });
export type RichDocJson = z.infer<typeof RichDocJsonSchema>;
