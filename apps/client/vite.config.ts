import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const sharedEntryPath = new URL(
  "../../packages/shared/src/index.ts",
  import.meta.url,
).pathname;

export default defineConfig({
  plugins: [
    react(),
    {
      name: "native-csp",
      transformIndexHtml: {
        order: "pre",
        handler(html) {
          // Native bundles use Tauri's deployment-specific CSP. Keeping the
          // Web-only meta policy would also enforce it and block the API origin.
          if (process.env.OMNISPARK_NATIVE_BUILD !== "1") return html;
          return html
            .replace(
              /\s*<meta\b(?=[^>]*\bhttp-equiv\s*=\s*["']Content-Security-Policy["'])[^>]*>/gi,
              "",
            )
            .replace(/<html\b/i, '<html data-native-app="true"')
            .replace(
              /(<meta\b(?=[^>]*\bname\s*=\s*["']viewport["'])[^>]*\bcontent\s*=\s*["'])[^"']*(["'])/i,
              "$1width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover$2",
            );
        },
      },
    },
  ],
  resolve: {
    alias: {
      "@omnispark/shared": sharedEntryPath,
    },
  },
  build: {
    outDir: "dist",
    sourcemap: true,
    target: "es2022",
    rollupOptions: {
      output: {
        manualChunks: {
          "react-vendor": ["react", "react-dom", "zustand"],
          "tiptap-editor": [
            "@tiptap/react",
            "@tiptap/starter-kit",
            "@tiptap/extension-underline",
            "@tiptap/extension-highlight",
            "@tiptap/extension-text-style",
            "@tiptap/extension-color",
            "@tiptap/extension-link",
            "@tiptap/extension-placeholder",
          ],
          "markdown-katex": [
            "react-markdown",
            "remark-gfm",
            "remark-math",
            "rehype-katex",
            "katex",
            "prism-react-renderer",
          ],
        },
      },
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/__tests__/setup.ts"],
    css: false,
  },
});
