import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const sharedEntryPath = new URL(
  "../../packages/shared/src/index.ts",
  import.meta.url,
).pathname;

export default defineConfig({
  plugins: [react()],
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
