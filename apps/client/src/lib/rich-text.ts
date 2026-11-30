import {
  preflightRawRichDoc,
  RichDocJsonSchema,
  SafeLinkHrefSchema,
  type RichDocJson,
  type RichMark,
  type RichNode,
} from "@omnispark/shared";

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

/**
 * Validates and normalizes untrusted or incoming RichDoc JSON strictly via @omnispark/shared.
 * Throws ZodError on prototype pollution, excessive depth/size, disallowed nodes/marks, or unsafe links.
 */
export function normalizeRichDoc(raw: unknown): RichDocJson {
  return RichDocJsonSchema.parse(raw);
}

/**
 * Validates a hyperlink href strictly against SafeLinkHrefSchema (https:, http:, mailto: only).
 * Returns trimmed valid href or null if unsafe (e.g., javascript:, data:, file:, embedded credentials).
 */
export function sanitizeLinkHref(rawHref: string): string | null {
  const trimmed = rawHref.trim();
  const parsed = SafeLinkHrefSchema.safeParse(trimmed);
  return parsed.success ? parsed.data : null;
}

/**
 * Converts RGB(A) or named hex strings from Tiptap's DOM color picker into strict 6-digit #RRGGBB,
 * or undefined if invalid.
 */
export function normalizeHexColor(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (HEX_COLOR_RE.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  const rgbMatch = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i.exec(
    trimmed,
  );
  if (rgbMatch) {
    const [r, g, b] = [
      Number(rgbMatch[1]),
      Number(rgbMatch[2]),
      Number(rgbMatch[3]),
    ];
    if (r <= 255 && g <= 255 && b <= 255) {
      const hex = [r, g, b]
        .map((n) => n.toString(16).padStart(2, "0"))
        .join("")
        .toUpperCase();
      return `#${hex}`;
    }
  }
  return undefined;
}

/**
 * Re-exported non-recursive bounded preflight check from @omnispark/shared (CONTRACT §6.1 & GPT Blocker #4).
 */
export const preflightRawTiptapInput = preflightRawRichDoc;

/**
 * Bounded preflight (shared non-recursive checker) -> iterative (non-recursive) Tiptap normalization
 * -> strict `RichDocJsonSchema.parse(...)`.
 * Never recurses on untrusted input and rejects disallowed nodes or oversized trees before transformation.
 */
export function prepareTiptapJsonForSend(editorJson: unknown): RichDocJson {
  const pre = preflightRawRichDoc(editorJson);
  if (!pre.ok) {
    throw new Error(pre.reason);
  }
  const cleaned = cleanTiptapTreeIteratively(editorJson as Record<string, unknown>);
  return RichDocJsonSchema.parse(cleaned);
}

function cleanTiptapMark(rawMark: unknown): RichMark | null {
  if (!rawMark || typeof rawMark !== "object" || Array.isArray(rawMark)) {
    return null;
  }
  const m = rawMark as Record<string, unknown>;
  const type = m.type;
  const attrs =
    m.attrs && typeof m.attrs === "object" && !Array.isArray(m.attrs)
      ? (m.attrs as Record<string, unknown>)
      : undefined;

  switch (type) {
    case "bold":
    case "italic":
    case "underline":
    case "strike":
    case "code":
      return { type };
    case "highlight": {
      const color = normalizeHexColor(attrs?.color);
      return color ? { type: "highlight", attrs: { color } } : { type: "highlight" };
    }
    case "textStyle": {
      const color = normalizeHexColor(attrs?.color);
      return color ? { type: "textStyle", attrs: { color } } : { type: "textStyle" };
    }
    case "link": {
      const href = typeof attrs?.href === "string" ? sanitizeLinkHref(attrs.href) : null;
      if (!href) return null;
      return {
        type: "link",
        attrs: {
          href,
          target: "_blank",
          rel: "noopener noreferrer",
        },
      };
    }
    default:
      return null;
  }
}

function cleanTiptapTreeIteratively(
  root: Record<string, unknown>,
): Record<string, unknown> {
  const buildShell = (n: Record<string, unknown>): Record<string, unknown> => {
    const type = n.type;
    const attrs =
      n.attrs && typeof n.attrs === "object" && !Array.isArray(n.attrs)
        ? (n.attrs as Record<string, unknown>)
        : undefined;

    switch (type) {
      case "doc":
        return { type: "doc", content: [] as Record<string, unknown>[] };
      case "paragraph":
      case "bulletList":
      case "listItem":
      case "blockquote":
        return { type };
      case "hardBreak":
      case "horizontalRule":
        return { type };
      case "heading": {
        const rawLevel = typeof attrs?.level === "number" ? Math.round(attrs.level) : 2;
        const level = Math.min(4, Math.max(1, rawLevel));
        return { type: "heading", attrs: { level } };
      }
      case "orderedList": {
        const start =
          typeof attrs?.start === "number" && attrs.start >= 1 && attrs.start <= 1000
            ? Math.round(attrs.start)
            : undefined;
        return start !== undefined
          ? { type: "orderedList", attrs: { start } }
          : { type: "orderedList" };
      }
      case "codeBlock": {
        const rawLang = typeof attrs?.language === "string" ? attrs.language.trim() : "";
        const safeLang = /^[a-zA-Z0-9_+#.-]{1,32}$/.test(rawLang) ? rawLang : null;
        return { type: "codeBlock", attrs: { language: safeLang } };
      }
      case "text": {
        const text = typeof n.text === "string" ? n.text : "";
        const rawMarks = Array.isArray(n.marks) ? n.marks : [];
        const marks = rawMarks
          .map(cleanTiptapMark)
          .filter((item): item is RichMark => item !== null)
          .slice(0, 8);
        return marks.length > 0 ? { type: "text", text, marks } : { type: "text", text };
      }
      default:
        // Reject unknown node types rather than silently transforming raw HTML nodes
        throw new Error(`Disallowed rich document node type: ${String(type)}`);
    }
  };

  const cleanedRoot = buildShell(root);
  const stack: Array<{
    raw: Record<string, unknown>;
    target: Record<string, unknown>;
  }> = [{ raw: root, target: cleanedRoot }];

  while (stack.length > 0) {
    const { raw, target } = stack.pop()!;
    const rawContent = Array.isArray(raw.content)
      ? (raw.content as Record<string, unknown>[])
      : undefined;
    if (!rawContent || rawContent.length === 0) continue;

    const targetChildren: Record<string, unknown>[] = [];
    for (const childRaw of rawContent) {
      const childClean = buildShell(childRaw);
      targetChildren.push(childClean);
    }
    target.content = targetChildren;

    for (let i = rawContent.length - 1; i >= 0; i -= 1) {
      stack.push({ raw: rawContent[i]!, target: targetChildren[i]! });
    }
  }

  return cleanedRoot;
}

/**
 * Serializes a validated RichDocJson AST into clean Markdown for LLM prompts and fallback display.
 */
export function richDocToMarkdown(doc: RichDocJson): string {
  const blocks: string[] = [];
  for (const node of doc.content) {
    const rendered = serializeBlockNode(node, 0);
    if (rendered !== null) blocks.push(rendered);
  }
  return blocks.join("\n\n").trim();
}

function serializeBlockNode(node: RichNode, indent: number): string | null {
  const pad = "  ".repeat(indent);
  switch (node.type) {
    case "paragraph":
      return `${pad}${serializeInlineNodes(node.content ?? [])}`;
    case "heading": {
      const level = Number(node.attrs?.level ?? 2);
      const hashes = "#".repeat(Math.min(4, Math.max(1, level)));
      return `${pad}${hashes} ${serializeInlineNodes(node.content ?? [])}`;
    }
    case "blockquote": {
      const inner = (node.content ?? [])
        .map((c) => serializeBlockNode(c, 0))
        .filter((s): s is string => Boolean(s))
        .join("\n");
      return inner
        .split("\n")
        .map((line) => `${pad}> ${line}`)
        .join("\n");
    }
    case "codeBlock": {
      const lang = typeof node.attrs?.language === "string" ? node.attrs.language : "";
      const text = (node.content ?? []).map((c) => c.text ?? "").join("");
      return `${pad}\`\`\`${lang}\n${text}\n${pad}\`\`\``;
    }
    case "bulletList": {
      return (node.content ?? [])
        .map((item) => {
          const text = (item.content ?? [])
            .map((c) => serializeBlockNode(c, 0))
            .filter((s): s is string => Boolean(s))
            .join("\n");
          return `${pad}- ${text}`;
        })
        .join("\n");
    }
    case "orderedList": {
      const start = Number(node.attrs?.start ?? 1);
      return (node.content ?? [])
        .map((item, idx) => {
          const text = (item.content ?? [])
            .map((c) => serializeBlockNode(c, 0))
            .filter((s): s is string => Boolean(s))
            .join("\n");
          return `${pad}${start + idx}. ${text}`;
        })
        .join("\n");
    }
    case "horizontalRule":
      return `${pad}---`;
    default:
      return serializeInlineNodes(node.content ?? []);
  }
}

function serializeInlineNodes(nodes: RichNode[]): string {
  return nodes
    .map((node) => {
      if (node.type === "hardBreak") return "  \n";
      if (node.type !== "text") return serializeInlineNodes(node.content ?? []);
      let out = node.text ?? "";
      for (const mark of node.marks ?? []) {
        switch (mark.type) {
          case "code":
            out = `\`${out.replace(/`/g, "\\`")}\``;
            break;
          case "bold":
            out = `**${out}**`;
            break;
          case "italic":
            out = `*${out}*`;
            break;
          case "strike":
            out = `~~${out}~~`;
            break;
          case "underline":
            out = `__${out}__`;
            break;
          case "highlight":
            out = `==${out}==`;
            break;
          case "link":
            out = `[${out}](${mark.attrs.href})`;
            break;
          case "textStyle":
            break;
        }
      }
      return out;
    })
    .join("");
}

/**
 * Iteratively extracts plain text from a validated RichDocJson AST for titles, search queries, and empty checks.
 */
export function extractPlainTextFromRichDoc(doc: RichDocJson): string {
  const chunks: string[] = [];
  const stack: RichNode[] = [...doc.content].reverse();

  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "text" && typeof node.text === "string") {
      chunks.push(node.text);
    } else if (node.type === "hardBreak") {
      chunks.push("\n");
    } else if (Array.isArray(node.content) && node.content.length > 0) {
      if (chunks.length > 0 && node.type !== "listItem") {
        chunks.push(" ");
      }
      for (let i = node.content.length - 1; i >= 0; i -= 1) {
        stack.push(node.content[i]!);
      }
    }
  }

  return chunks.join("").replace(/\s+/g, " ").trim();
}

/**
 * Helper to create a clean RichDocJson from plain text lines (useful for tests & programmatic sends).
 */
export function plainTextToRichDoc(text: string): RichDocJson {
  const paragraphs = text.split(/\n{2,}/).filter((p) => p.length > 0);
  if (paragraphs.length === 0) {
    return RichDocJsonSchema.parse({ type: "doc", content: [] });
  }
  return RichDocJsonSchema.parse({
    type: "doc",
    content: paragraphs.map((p) => ({
      type: "paragraph",
      content: [{ type: "text", text: p }],
    })),
  });
}
