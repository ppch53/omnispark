/**
 * @omnispark/client M0 Placeholder
 * Owner: Antigravity (Gemini)
 * Full React + Tiptap WYSIWYG + Markdown/KaTeX + Selection UI will be built on branch `feat/fe-m1` once M0 contracts are finalized.
 */
import { DEFAULT_SELECTION_PRESETS, TAURI_COMMANDS } from "@omnispark/shared";

export const CLIENT_BOOT_META = {
  presetCount: DEFAULT_SELECTION_PRESETS.length,
  commands: TAURI_COMMANDS,
} as const;
