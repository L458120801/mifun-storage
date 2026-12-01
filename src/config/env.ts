import "dotenv/config";
import { resolve } from "node:path";
import { z } from "zod";

const defaultSqliteUrl = `file:${resolve(process.cwd(), "data/tgfs.db")}`;

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3_000),
  WEB_BASE_PATH: z
    .string()
    .trim()
    .default("")
    .transform((value) => value.replace(/^\/+|\/+$/g, ""))
    .refine(
      (value) =>
        value === "" ||
        value.split("/").every(
          (segment) =>
            /^[A-Za-z0-9._~-]+$/.test(segment) &&
            segment !== "." &&
            segment !== "..",
        ),
      "必须是仅包含字母、数字、点、连字符、下划线、波浪号和斜杠的子路径",
    )
    .transform((value) => (value ? "/" + value : "")),
  SITE_URL: z
    .preprocess(
      (value) =>
        typeof value === "string" ? value.trim() || undefined : value,
      z.string().url().optional(),
    )
    .transform((value) => value?.replace(/\/+$/, "")),
  ABOUT_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  DATABASE_URL: z
    .string()
    .trim()
    .optional()
    .transform((value) => value || defaultSqliteUrl),
  TELEGRAM_BOT_TOKEN: z.string().min(1),
  TELEGRAM_STORAGE_CHAT_ID: z.string().regex(/^-?\d+$/),
  ADMIN_TOKEN: z.string().trim().default(""),
  MAX_UPLOAD_SIZE: z.coerce
    .number()
    .int()
    .positive()
    .default(50 * 1024 * 1024),
  MAX_DOWNLOAD_SIZE: z.coerce
    .number()
    .int()
    .positive()
    .default(20 * 1024 * 1024),
  FILE_CACHE_TTL_HOURS: z.coerce
    .number()
    .int()
    .min(0)
    .default(24),
  FILE_CACHE_MAX_SIZE_MIB: z.coerce
    .number()
    .int()
    .positive()
    .default(1024),
}).superRefine((config, context) => {
  if (config.FILE_CACHE_MAX_SIZE_MIB * 1024 * 1024 < config.MAX_DOWNLOAD_SIZE) {
    context.addIssue({
      code: "custom",
      path: ["FILE_CACHE_MAX_SIZE_MIB"],
      message: "换算为字节后必须不小于 MAX_DOWNLOAD_SIZE",
    });
  }
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(
  environment: NodeJS.ProcessEnv = process.env,
): AppConfig {
  const result = envSchema.safeParse(environment);

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`环境变量配置无效：${details}`);
  }

  return result.data;
}
