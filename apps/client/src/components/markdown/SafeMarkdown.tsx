import { Check, Copy, ExternalLink, ShieldAlert } from "lucide-react";
import { Highlight, themes } from "prism-react-renderer";
import React, { useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { sanitizeLinkHref } from "../../lib/rich-text.js";

export interface SafeMarkdownProps {
  markdown: string;
  className?: string;
}

/**
 * Security-hardened Markdown + GFM + KaTeX renderer (CONTRACT §6.1 & Handoff §4.2):
 * - NO `rehype-raw` and NO `dangerouslySetInnerHTML` anywhere; raw HTML tags in markdown are escaped as inert text.
 * - KaTeX enforced with `{ trust: false, maxExpand: 500, throwOnError: false }`.
 * - Links strictly validated against `SafeLinkHrefSchema` (`https:`, `http:`, `mailto:`) + `target="_blank" rel="noopener noreferrer"`.
 * - External `<img>` tags blocked from auto-fetching untrusted remote tracking pixels.
 */
const KATEX_SAFE_OPTIONS = {
  trust: false,
  maxExpand: 500,
  throwOnError: false,
  strict: "ignore",
} as const;

export const SafeMarkdown: React.FC<SafeMarkdownProps> = React.memo(
  ({ markdown, className }) => {
    const components: Components = {
      a({ href, children }) {
        const safeHref = typeof href === "string" ? sanitizeLinkHref(href) : null;
        if (!safeHref) {
          return (
            <span
              className="text-ink-muted underline decoration-dotted"
              title="已拦截不安全链接协议"
            >
              {children}
            </span>
          );
        }
        return (
          <a
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-0.5 font-medium text-accent underline decoration-accent/40 underline-offset-2 transition-colors hover:text-accent-hover"
          >
            <span>{children}</span>
            <ExternalLink className="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
          </a>
        );
      },

      img({ alt, src }) {
        // Block automatic untrusted external HTTP(S) image fetches (prevent IP/beacon leaks)
        return (
          <span
            role="note"
            data-testid="blocked-remote-image"
            className="my-1.5 inline-flex items-center gap-1.5 rounded-md border border-line bg-canvas-subtle px-2.5 py-1 text-xs text-ink-secondary"
          >
            <ShieldAlert className="h-3.5 w-3.5 text-amber-500 shrink-0" />
            <span>已阻断未授权外部图片自动加载{alt ? `（${alt}）` : ""}</span>
            {src && sanitizeLinkHref(src) ? (
              <a
                href={sanitizeLinkHref(src)!}
                target="_blank"
                rel="noopener noreferrer"
                className="ml-1 text-accent underline"
              >
                查看链接
              </a>
            ) : null}
          </span>
        );
      },

      code({ className: codeClass, children }) {
        const rawCode = String(children ?? "").replace(/\n$/, "");
        const langMatch = /language-([a-zA-Z0-9_+#.-]+)/.exec(codeClass ?? "");
        const isMultiline = rawCode.includes("\n") || Boolean(langMatch);

        if (!isMultiline) {
          return (
            <code className="rounded bg-canvas-subtle px-1.5 py-0.5 font-mono text-[0.84em] text-ink">
              {rawCode}
            </code>
          );
        }

        return <HighlightedCodeBlock code={rawCode} language={langMatch?.[1] ?? "text"} />;
      },

      pre({ children }) {
        return <>{children}</>;
      },

      table({ children }) {
        return (
          <div className="my-3 overflow-x-auto rounded-lg border border-line">
            <table className="w-full border-collapse text-left text-sm">{children}</table>
          </div>
        );
      },

      th({ children }) {
        return (
          <th className="border-b border-line bg-canvas-subtle px-3 py-2 font-semibold text-ink">
            {children}
          </th>
        );
      },

      td({ children }) {
        return (
          <td className="border-b border-line/60 px-3 py-2 text-ink-secondary last:border-b-0">
            {children}
          </td>
        );
      },

      blockquote({ children }) {
        return (
          <blockquote className="my-2.5 border-l-[3px] border-accent/60 bg-canvas-subtle/50 py-1 pl-3.5 pr-2 text-ink-secondary">
            {children}
          </blockquote>
        );
      },

      ul({ children }) {
        return <ul className="my-2 list-disc space-y-1 pl-5">{children}</ul>;
      },

      ol({ children }) {
        return <ol className="my-2 list-decimal space-y-1 pl-5">{children}</ol>;
      },

      h1({ children }) {
        return (
          <h2 className="mt-4 mb-2 text-lg font-semibold tracking-tight text-ink">
            {children}
          </h2>
        );
      },

      h2({ children }) {
        return (
          <h3 className="mt-3.5 mb-1.5 text-base font-semibold tracking-tight text-ink">
            {children}
          </h3>
        );
      },

      h3({ children }) {
        return (
          <h4 className="mt-3 mb-1 text-sm font-semibold text-ink">{children}</h4>
        );
      },

      p({ children }) {
        return <p className="my-2 leading-[1.68] first:mt-0 last:mb-0">{children}</p>;
      },
    };

    return (
      <div className={`omnispark-markdown text-[0.9375rem] text-ink ${className ?? ""}`}>
        <ReactMarkdown
          remarkPlugins={[remarkGfm, remarkMath]}
          rehypePlugins={[[rehypeKatex, KATEX_SAFE_OPTIONS]]}
          urlTransform={(url) => sanitizeLinkHref(url) ?? ""}
          components={components}
        >
          {markdown}
        </ReactMarkdown>
      </div>
    );
  },
);

SafeMarkdown.displayName = "SafeMarkdown";

const HighlightedCodeBlock: React.FC<{ code: string; language: string }> = ({
  code,
  language,
}) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard permission errors
    }
  };

  return (
    <div className="my-3 overflow-hidden rounded-xl border border-line bg-[#11151C] text-slate-100 shadow-sm">
      <div className="flex items-center justify-between border-b border-white/10 bg-white/[0.03] px-3.5 py-1.5 text-xs text-slate-400">
        <span className="font-mono lowercase tracking-wide">{language}</span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
          aria-label="复制代码"
        >
          {copied ? (
            <>
              <Check className="h-3.5 w-3.5 text-emerald-400" />
              <span className="text-emerald-400">已复制</span>
            </>
          ) : (
            <>
              <Copy className="h-3.5 w-3.5" />
              <span>复制</span>
            </>
          )}
        </button>
      </div>
      <Highlight theme={themes.nightOwl} code={code} language={language}>
        {({ style, tokens, getLineProps, getTokenProps }) => (
          <pre
            style={{ ...style, backgroundColor: "transparent" }}
            className="overflow-x-auto p-3.5 font-mono text-[0.825rem] leading-relaxed"
          >
            {tokens.map((line, i) => (
              <div key={i} {...getLineProps({ line })}>
                {line.map((token, key) => (
                  <span key={key} {...getTokenProps({ token })} />
                ))}
              </div>
            ))}
          </pre>
        )}
      </Highlight>
    </div>
  );
};
