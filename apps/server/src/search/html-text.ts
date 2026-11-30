/** html → text: drop script/style/noscript/template/svg, strip tags, decode basic entities, collapse whitespace. */
export function htmlToText(html: string): string {
  let out = html.replace(/<(script|style|noscript|template|svg)[\s\S]*?<\/\1>/gi, " ");
  out = out.replace(/<!--[\s\S]*?-->/g, " ");
  out = out.replace(/<br\s*\/?>/gi, "\n");
  out = out.replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, "\n");
  out = out.replace(/<[^>]+>/g, " ");
  out = decodeEntities(out);
  out = out.replace(/[ \t]+/g, " ").replace(/\n\s+/g, "\n").replace(/\n{3,}/g, "\n\n");
  return out.trim();
}

export function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/g, " ");
}

const MARKER_WORDS = /<{2,}|>{2,}|UNTRUSTED_WEB_CONTENT_BEGIN|UNTRUSTED_WEB_CONTENT_END/g;

/** Strip sequences that could forge the context boundary markers. */
export function sanitizeForContext(text: string): string {
  return text.replace(MARKER_WORDS, " ");
}
