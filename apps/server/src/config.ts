import { z } from "zod";

const hex64 = z.string().regex(/^[0-9a-fA-F]{64}$/, "must be exactly 64 hex chars");
const boolStr = z
  .enum(["true", "false", "1", "0"])
  .default("false")
  .transform((v) => v === "true" || v === "1");

function noPlaceholder(key: string) {
  return (val: string, ctx: z.RefinementCtx) => {
    if (val.startsWith("replace_with")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${key} still has a placeholder value; generate a real secret`,
      });
    }
  };
}

const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  HOST: z.string().min(1).default("0.0.0.0"),
  PUBLIC_ORIGIN: z
    .string()
    .url()
    .refine((v) => {
      try {
        const u = new URL(v);
        return (u.protocol === "https:" || u.protocol === "http:") && !u.pathname.replace(/\/+$/, "");
      } catch {
        return false;
      }
    }, "PUBLIC_ORIGIN must be an http(s) origin without path"),
  SQLITE_PATH: z.string().min(1).default("./data/omnispark.db"),
  APP_BUNDLE_ID: z.string().min(1).default("io.qzz.ppch.omnispark"),
  ANDROID_APP_LINK_SHA256: z.string().default(""),
  SERVER_ENCRYPTION_KEY: hex64.superRefine(noPlaceholder("SERVER_ENCRYPTION_KEY")),
  JWT_SECRET: z.string().min(32).superRefine(noPlaceholder("JWT_SECRET")),
  ACCESS_KEY_PEPPER: z.string().min(32).superRefine(noPlaceholder("ACCESS_KEY_PEPPER")),
  BOOTSTRAP_ADMIN_EMAIL: z.string().email().optional(),
  BOOTSTRAP_ADMIN_ACCESS_KEY: z.string().min(32).superRefine(noPlaceholder("BOOTSTRAP_ADMIN_ACCESS_KEY")).optional(),
  GITHUB_CLIENT_ID: z.string().default(""),
  GITHUB_CLIENT_SECRET: z.string().default(""),
  GOOGLE_CLIENT_ID: z.string().default(""),
  GOOGLE_CLIENT_SECRET: z.string().default(""),
  SEARXNG_INTERNAL_URL: z
    .string()
    .default("")
    .superRefine((val, ctx) => {
      if (val === "") return;
      try {
        const u = new URL(val);
        if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error();
      } catch {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "SEARXNG_INTERNAL_URL must be a valid http(s) URL" });
      }
    }),
  TAVILY_API_KEY: z.string().default(""),
  BOCHA_API_KEY: z.string().default(""),
  R2_ACCOUNT_ID: z.string().default(""),
  R2_ACCESS_KEY_ID: z.string().default(""),
  R2_SECRET_ACCESS_KEY: z.string().default(""),
  R2_BUCKET_NAME: z.string().default("omnispark-vault"),
  R2_ENDPOINT: z.string().default(""),
  R2_BACKUP_CRON: z.string().default("0 */6 * * *"),
  R2_BACKUP_RETENTION_COUNT: z.coerce.number().int().min(1).default(30),
  TRUST_PROXY: boolStr,
  ALLOWED_ORIGINS: z.string().default(""),
  WEB_DIST_DIR: z.string().default(""),
  COOKIE_SECURE: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((v) => v === "true" || v === "1"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  CSP_CONNECT_SRC_EXTRA: z.string().default(""),
});

export type AppConfig = ReturnType<typeof buildConfig>;

function buildConfig(env: z.infer<typeof EnvSchema>) {
  const r2Configured =
    env.R2_ACCOUNT_ID !== "" && env.R2_ACCESS_KEY_ID !== "" && env.R2_SECRET_ACCESS_KEY !== "";
  const r2Partial =
    [env.R2_ACCOUNT_ID, env.R2_ACCESS_KEY_ID, env.R2_SECRET_ACCESS_KEY].some((v) => v !== "") &&
    !r2Configured;
  if (r2Partial) {
    throw new Error("R2 configuration is all-or-none: R2_ACCOUNT_ID/R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY");
  }
  const r2Endpoint = r2Configured
    ? env.R2_ENDPOINT || `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`
    : "";
  const publicOrigin = env.PUBLIC_ORIGIN.replace(/\/+$/, "");
  const allowedOrigins = new Set<string>([
    publicOrigin,
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
    ...env.ALLOWED_ORIGINS.split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  ]);
  return {
    port: env.PORT,
    host: env.HOST,
    publicOrigin,
    sqlitePath: env.SQLITE_PATH,
    appBundleId: env.APP_BUNDLE_ID,
    androidAppLinkSha256: env.ANDROID_APP_LINK_SHA256.split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    serverEncryptionKey: Buffer.from(env.SERVER_ENCRYPTION_KEY, "hex"),
    jwtSecret: env.JWT_SECRET,
    accessKeyPepper: env.ACCESS_KEY_PEPPER,
    bootstrapAdminEmail: env.BOOTSTRAP_ADMIN_EMAIL ?? null,
    bootstrapAdminAccessKey: env.BOOTSTRAP_ADMIN_ACCESS_KEY ?? null,
    oauth: {
      github:
        env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET
          ? { clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET }
          : null,
      google:
        env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
          ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET }
          : null,
    },
    searxngInternalUrl: env.SEARXNG_INTERNAL_URL || null,
    tavilyApiKey: env.TAVILY_API_KEY || null,
    bochaApiKey: env.BOCHA_API_KEY || null,
    r2: r2Configured
      ? {
          accountId: env.R2_ACCOUNT_ID,
          accessKeyId: env.R2_ACCESS_KEY_ID,
          secretAccessKey: env.R2_SECRET_ACCESS_KEY,
          bucketName: env.R2_BUCKET_NAME,
          endpoint: r2Endpoint,
        }
      : null,
    r2BackupCron: env.R2_BACKUP_CRON,
    r2BackupRetentionCount: env.R2_BACKUP_RETENTION_COUNT,
    trustProxy: env.TRUST_PROXY,
    allowedOrigins,
    webDistDir: env.WEB_DIST_DIR || null,
    cookieSecure: env.COOKIE_SECURE,
    logLevel: env.LOG_LEVEL,
    cspConnectSrcExtra: env.CSP_CONNECT_SRC_EXTRA.split(/\s+/).filter(Boolean),
  };
}

export function loadConfig(envIn: Record<string, string | undefined> = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(envIn);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid server configuration: ${issues}`);
  }
  return buildConfig(parsed.data);
}
