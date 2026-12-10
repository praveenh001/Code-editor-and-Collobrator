const path = require("path");
const crypto = require("crypto");
const { z } = require("zod");

require("dotenv").config({ path: path.resolve(__dirname, "../../.env") });

const defaultOrigins = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
  "https://codesync-1-0.onrender.com",
];

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  CLIENT_URL: z.string().optional(),
  SESSION_SECRET: z.string().optional(),
  DATA_ENCRYPTION_KEY: z.string().optional(),
  EXECUTION_MODE: z.enum(["auto", "docker", "remote", "disabled"]).default("auto"),
  SANDBOX_IMAGE: z.string().min(1).max(128).default("codesync-sandbox:latest"),
  SANDBOX_SERVICE_URL: z.string().optional(),
  SANDBOX_API_KEY: z.string().optional(),
  STORAGE_MODE: z.enum(["memory", "sqlite"]).default("memory"),
  DB_PATH: z.string().default(path.resolve(__dirname, "../../data/codesync.sqlite")),
  TRUST_PROXY: z.string().default("1"),
  ALLOW_INSECURE_HTTP: z.string().default("false"),
});

function parseEnv(rawEnv = process.env) {
  const parsed = envSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const data = parsed.data;
  const isProd = data.NODE_ENV === "production";

  let sessionSecret = data.SESSION_SECRET;
  if (!sessionSecret || sessionSecret.length < 32) {
    if (isProd) {
      console.error(
        "[SECURITY WARNING] SESSION_SECRET is not configured (>= 32 chars). Using an ephemeral per-process CSPRNG secret; sessions will not survive restarts. Set SESSION_SECRET in your deployment environment."
      );
    }
    // Ephemeral per-process random secret when unset (never hardcoded).
    sessionSecret = crypto.randomBytes(32).toString("hex");
  }

  let sandboxUrl = data.SANDBOX_SERVICE_URL?.trim() || "";
  if (sandboxUrl) {
    try {
      const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(sandboxUrl);
      const defaultScheme = sandboxUrl.includes(".onrender.com") ? "https://" : "http://";
      const normalized = hasScheme ? sandboxUrl : `${defaultScheme}${sandboxUrl}`;
      const u = new URL(normalized);
      if (u.protocol !== "http:" && u.protocol !== "https:") {
        throw new Error("Invalid protocol");
      }
      const isPrivateHost =
        u.hostname === "localhost" ||
        u.hostname === "127.0.0.1" ||
        u.hostname === "sandbox" ||
        u.hostname.endsWith(".internal") ||
        !u.hostname.includes(".");
      if (isProd && u.protocol !== "https:" && !isPrivateHost) {
        throw new Error("SANDBOX_SERVICE_URL must use HTTPS or internal private networking in production.");
      }
      sandboxUrl = u.toString().replace(/\/+$/, "");
    } catch (err) {
      throw new Error(`Invalid SANDBOX_SERVICE_URL: ${err.message}`);
    }
  }

  const extraOrigins = (data.CLIENT_URL || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const allowedOrigins = Array.from(new Set([...defaultOrigins, ...extraOrigins]));

  let encryptionKey = null;
  if (data.DATA_ENCRYPTION_KEY) {
    const buf = Buffer.from(data.DATA_ENCRYPTION_KEY, "hex");
    if (buf.length !== 32) {
      throw new Error("DATA_ENCRYPTION_KEY must be a 64-character hex string (32 bytes).");
    }
    encryptionKey = buf;
  }

  let trustProxy = false;
  if (data.TRUST_PROXY === "true") trustProxy = true;
  else if (data.TRUST_PROXY === "false") trustProxy = false;
  else if (/^\d+$/.test(data.TRUST_PROXY)) trustProxy = Number(data.TRUST_PROXY);

  return {
    nodeEnv: data.NODE_ENV,
    isProd,
    isTest: data.NODE_ENV === "test",
    port: data.PORT,
    allowedOrigins,
    sessionSecret,
    encryptionKey,
    executionMode: data.EXECUTION_MODE,
    sandboxImage: data.SANDBOX_IMAGE,
    sandboxServiceUrl: sandboxUrl,
    sandboxApiKey: data.SANDBOX_API_KEY || "",
    storageMode: data.STORAGE_MODE,
    dbPath: path.resolve(data.DB_PATH),
    trustProxy,
    allowInsecureHttp: data.ALLOW_INSECURE_HTTP === "true",
  };
}

module.exports = {
  parseEnv,
  config: parseEnv(process.env),
};
