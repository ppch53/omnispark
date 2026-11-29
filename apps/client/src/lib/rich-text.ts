import {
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
 * Cleans Tiptap's internal editor.getJSON() representation (which may attach empty `attrs: {}`
 * on bold/italic/code marks or extra `class` attributes on links) and then validates + returns
 * the canonical `RichDocJsonSchema.parse(...)` output.
 */
export function prepareTiptapJsonForSend(editorJson: unknown): RichDocJson {
  const cleaned = cleanTiptapNode(editorJson);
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

function cleanTiptapNode(rawNode: unknown): Record<string, unknown> {
  if (!rawNode || typeof rawNode !== "object" || Array.isArray(rawNode)) {
    return { type: "doc", content: [] };
  }
  const n = rawNode as Record<string, unknown>;
  const type = n.type;
  const attrs =
    n.attrs && typeof n.attrs === "object" && !Array.isArray(n.attrs)
      ? (n.attrs as Record<string, unknown>)
      : undefined;
  const rawContent = Array.isArray(n.content) ? n.content : undefined;
  const children = rawContent?.map(cleanTiptapNode);

  switch (type) {
    case "doc":
      return { type: "doc", content: children ?? [] };
    case "paragraph":
    case "bulletList":
    case "listItem":
    case "blockquote":
      return children && children.length > 0
        ? { type, content: children }
        : { type };
    case "hardBreak":
    case "horizontalRule":
      return { type };
    case "heading": {
      const rawLevel = typeof attrs?.level === "number" ? Math.round(attrs.level) : 2;
      const level = Math.min(4, Math.max(1, rawLevel));
      return children && children.length > 0
        ? { type: "heading", attrs: { level }, content: children }
        : { type: "heading", attrs: { level } };
    }
    case "orderedList": {
      const start =
        typeof attrs?.start === "number" && attrs.start >= 1 && attrs.start <= 1000
          ? Math.round(attrs.start)
          : undefined;
      return {
        type: "orderedList",
        ...(start !== undefined ? { attrs: { start } } : {}),
        ...(children && children.length > 0 ? { content: children } : {}),
      };
    }
    case "codeBlock": {
      const rawLang = typeof attrs?.language === "string" ? attrs.language.trim() : "";
      const safeLang = /^[a-zA-Z0-9_+#.-]{1,32}$/.test(rawLang) ? rawLang : null;
      return {
        type: "codeBlock",
        attrs: { language: safeLang },
        ...(children && children.length > 0 ? { content: children } : {}),
      };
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
      return { type: "paragraph" };
  }
}

/**
 * Serializes a validated RichDocJson AST into clean Markdown for LLM prompts and fallback display.
 */
export function richDocToMarkdown(doc: RichDocJson): string {
  const validated = RichDocJsonSchema.parse(doc);
  const blocks = (validated.content ?? [])
    .map((node) => serializeBlockNode(node, 0))
    .filter((chunk) => chunk.length > 0);
  return blocks.join("\n\n").trim();
}

function serializeBlockNode(node: RichNode, indentLevel: number): string {
  const indent = "  ".repeat(indentLevel);
  switch (node.type) {
    case "paragraph":
      return serializeInlineNodes(node.content ?? []);
    case "heading": {
      const level = Math.min(
        4,
        Math.max(1, Number((node.attrs as { level?: number } | undefined)?.level ?? 2)),
      );
      return `${"#".repeat(level)} ${serializeInlineNodes(node.content ?? [])}`.trim();
    }
    case "blockquote": {
      const inner = (node.content ?? [])
        .map((child) => serializeBlockNode(child, indentLevel))
        .join("\n");
      return inner
        .split("\n")
        .map((line) => (line ? `> ${line}` : ">"))
        .join("\n");
    }
    case "codeBlock": {
      const lang =
        ((node.attrs as { language?: string | null } | undefined)?.language ?? "") || "";
      const codeText = (node.content ?? [])
        .map((c) => (c.type === "text" ? (c.text ?? "") : "\n"))
        .join("");
      return `\`\`\`${lang}\n${codeText}\n\`\`\``;
    }
    case "bulletList": {
      return (node.content ?? [])
        .map((item) => serializeListItem(item, `${indent}- `, indentLevel + 1))
        .join("\n");
    }
    case "orderedList": {
      const start = Number(
        (node.attrs as { start?: number } | undefined)?.start ?? 1,
      );
      return (node.content ?? [])
        .map((item, idx) =>
          serializeListItem(item, `${indent}${start + idx}. `, indentLevel + 1),
        )
        .join("\n");
    }
    case "listItem":
      return serializeListItem(node, `${indent}- `, indentLevel + 1);
    case "horizontalRule":
      return "---";
    case "hardBreak":
      return "  \n";
    case "text":
      return serializeTextNode(node);
    case "doc":
      return (node.content ?? [])
        .map((child) => serializeBlockNode(child, indentLevel))
        .join("\n\n");
  }
}

function serializeListItem(
  item: RichNode,
  prefix: string,
  childIndentLevel: number,
): string {
  const children = item.content ?? [];
  if (children.length === 0) return prefix.trimEnd();
  const lines = children.map((child, idx) => {
    const rendered = serializeBlockNode(child, childIndentLevel);
    return idx === 0 ? `${prefix}${rendered}` : `${"  ".repeat(childIndentLevel)}${rendered}`;
  });
  return lines.join("\n");
}

function serializeInlineNodes(nodes: RichNode[]): string {
  return nodes
    .map((n) => {
      if (n.type === "text") return serializeTextNode(n);
      if (n.type === "hardBreak") return "  \n";
      return serializeBlockNode(n, 0);
    })
    .join("");
}

function serializeTextNode(node: RichNode): string {
  let out = node.text ?? "";
  if (!out) return "";
  const marks = node.marks ?? [];
  // Code mark takes innermost precedence without nested markdown escaping
  const hasCode = marks.some((m) => m.type === "code");
  if (hasCode) {
    out = out.includes("`") ? `\`\` ${out} \`\`` : `\`${out}\``;
  }
  for (const mark of marks) {
    switch (mark.type) {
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
        // Clean GFM-safe emphasis preservation without raw HTML tags!
        if (!marks.some((m) => m.type === "italic")) {
          out = `_${out}_`;
        }
        break;
      case "link": {
        const safeHref = sanitizeLinkHref(mark.attrs.href);
        if (safeHref) {
          out = `[${out}](${safeHref})`;
        }
        break;
      }
      case "code":
      case "highlight":
      case "textStyle":
        break;
    }
  }
  return out;
}

export function extractPlainTextFromRichDoc(doc: RichDocJson): string {
  const out: string[] = [];
  const walk = (node: RichNode) => {
    if (node.type === "text" && node.text) {
      out.push(node.text);
    } else if (node.type === "hardBreak") {
      out.push("\n");
    }
    if (node.content) {
      for (const child of node.content) {
        walk(child);
      }
      if (
        node.type === "paragraph" ||
        node.type === "heading" ||
        node.type === "listItem" ||
        node.type === "codeBlock"
      ) {
        out.push("\n");
      }
    }
  };
  walk(doc);
  return out.join("").trim();
}

export function plainTextToRichDoc(text: string): RichDocJson {
  const trimmed = text.trim();
  if (!trimmed) {
    return RichDocJsonSchema.parse({ type: "doc", content: [] });
  }
  const paragraphs = trimmed.split(/\n{2,}/).map((para) => {
    const lines = para.split("\n");
    const content: RichNode[] = [];
    lines.forEach((line, idx) => {
      if (idx > 0) content.push({ type: "hardBreak" });
      if (line.length > 0) content.push({ type: "text", text: line });
    });
    return content.length > 0
      ? { type: "paragraph" as const, content }
      : { type: "paragraph" as const };
  });
  return RichDocJsonSchema.parse({ type: "doc", content: paragraphs });
}
