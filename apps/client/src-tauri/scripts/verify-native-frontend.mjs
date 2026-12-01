#!/usr/bin/env node
// Verify the actual Vite output before it is embedded into any native binary.
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url);
const html = readFileSync(new URL("dist/index.html", root), "utf8");
if (/<meta\b(?=[^>]*\bhttp-equiv\s*=\s*["']Content-Security-Policy["'])[^>]*>/i.test(html)) {
  throw new Error("Native frontend still contains a Web CSP meta tag that overrides the deployment allowlist");
}
if (!html.includes('data-native-app="true"') || !html.includes("user-scalable=no") || !html.includes("maximum-scale=1.0")) {
  throw new Error("Native frontend must retain its fixed-scale viewport");
}

const base = JSON.parse(readFileSync(new URL("tauri.conf.json", new URL("../", import.meta.url)), "utf8"));
const overlayPath = new URL("tauri.public.conf.json", new URL("../", import.meta.url));
const overlay = existsSync(overlayPath) ? JSON.parse(readFileSync(overlayPath, "utf8")) : {};
const csp = overlay.app?.security?.csp ?? base.app?.security?.csp;
if (typeof csp !== "string" || !csp.includes("connect-src ")) {
  throw new Error("Native bundles must retain an enforced Tauri CSP");
}
if (process.env.PUBLIC_ORIGIN) {
  const origin = new URL(process.env.PUBLIC_ORIGIN).origin;
  const connect = csp.split(";").find((directive) => directive.trim().startsWith("connect-src "))?.trim().split(/\s+/) ?? [];
  const ws = origin.replace(/^http/, "ws");
  if (!connect.includes(origin) || !connect.includes(ws)) {
    throw new Error("Native CSP must permit the deployment HTTP and WebSocket origins");
  }
}
console.log(`Verified native frontend CSP: ${fileURLToPath(new URL("dist/index.html", root))}`);
