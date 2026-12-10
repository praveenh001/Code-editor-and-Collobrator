/**
 * Isolated External Code Execution Service
 *
 * IMPORTANT: Deploy this service ONLY inside its own hardened container
 * (see sandbox-service/Dockerfile) with non-root user, dropped capabilities,
 * CPU/memory/PID cgroup limits, and egress network disabled at the container/platform layer.
 */
const express = require("express");
const helmet = require("helmet");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const PORT = Number(process.env.PORT || 4001);
const SANDBOX_API_KEY = process.env.SANDBOX_API_KEY || "";
const IS_PROD = process.env.NODE_ENV === "production";
const MAX_CODE_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_CONCURRENT = 4;
const WORK_ROOT = path.join(os.tmpdir(), "codesync-runner");

if (IS_PROD && (!SANDBOX_API_KEY || SANDBOX_API_KEY.length < 32)) {
  throw new Error("SANDBOX_API_KEY (>= 32 chars) is required in production.");
}

const app = express();
app.disable("x-powered-by");
app.use(helmet());
app.use(
  express.json({
    limit: "128kb",
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString("utf8");
    },
  })
);

let activeCount = 0;

function timingSafeHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyRequest(req, res, next) {
  if (!SANDBOX_API_KEY) return next();
  const ts = req.headers["x-sandbox-timestamp"];
  const sig = req.headers["x-sandbox-signature"];
  if (typeof ts !== "string" || typeof sig !== "string") {
    return res.status(401).json({ error: "Missing sandbox authentication headers." });
  }
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum) > 60_000) {
    return res.status(401).json({ error: "Expired sandbox request timestamp." });
  }
  const expected = crypto
    .createHmac("sha256", SANDBOX_API_KEY)
    .update(`${ts}.${req.rawBody || ""}`)
    .digest("hex");
  if (!timingSafeHex(sig, expected)) {
    return res.status(403).json({ error: "Invalid sandbox signature." });
  }
  return next();
}

function runSpawned(cmd, args, cwd, timeoutMs) {
  return new Promise((resolve) => {
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const cleanEnv = {
      PATH: process.platform === "win32"
        ? (process.env.PATH || "")
        : "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      HOME: cwd,
      TMPDIR: cwd,
      ...(process.platform === "win32" && process.env.SystemRoot
        ? { SystemRoot: process.env.SystemRoot }
        : {}),
    };

    const proc = spawn(cmd, args, {
      cwd,
      shell: false,
      env: cleanEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const out = stdout.toString("utf8");
      const err = stderr.toString("utf8");
      let combined = out + (err ? (out ? "\n" : "") + err : "");
      if (truncated) combined += "\n[Output truncated: exceeded 64 KB limit]";
      if (timedOut) combined += "\n[Execution timed out after 10 seconds]";
      resolve({ exitCode: timedOut ? 1 : exitCode ?? 1, output: combined });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, timeoutMs);

    const append = (buf, chunk) => {
      const total = stdout.length + stderr.length;
      if (total >= MAX_OUTPUT_BYTES) {
        truncated = true;
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        return buf;
      }
      const rem = MAX_OUTPUT_BYTES - total;
      if (chunk.length > rem) {
        truncated = true;
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        return Buffer.concat([buf, chunk.subarray(0, rem)]);
      }
      return Buffer.concat([buf, chunk]);
    };

    proc.stdout.on("data", (c) => {
      stdout = append(stdout, c);
    });
    proc.stderr.on("data", (c) => {
      stderr = append(stderr, c);
    });
    proc.on("error", () => {
      stderr = Buffer.from(`Failed to start ${cmd}`, "utf8");
      finish(1);
    });
    proc.on("close", (code) => finish(code));
  });
}

app.get("/", (_req, res) => {
  res.json({ status: "ok" });
});

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.post("/execute", verifyRequest, async (req, res) => {
  const { language, code, timeoutMs } = req.body || {};
  if (typeof language !== "string" || typeof code !== "string") {
    return res.status(400).json({ output: "Invalid payload.", exitCode: 1, error: true });
  }
  if (Buffer.byteLength(code, "utf8") > MAX_CODE_BYTES) {
    return res.status(413).json({ output: "Code exceeds 64 KB limit.", exitCode: 1, error: true });
  }
  if (activeCount >= MAX_CONCURRENT) {
    return res.status(429).json({ output: "Sandbox busy, retry shortly.", exitCode: 1, error: true });
  }

  const effectiveTimeout = Math.min(Math.max(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, 1000), 10_000);
  activeCount++;
  fs.mkdirSync(WORK_ROOT, { recursive: true, mode: 0o700 });
  const runDir = fs.mkdtempSync(path.join(WORK_ROOT, "job-"));

  try {
    let result;
    if (language === "javascript") {
      const f = path.join(runDir, "main.js");
      fs.writeFileSync(f, code, { encoding: "utf8", mode: 0o600 });
      result = await runSpawned("node", [f], runDir, effectiveTimeout);
    } else if (language === "python") {
      const f = path.join(runDir, "main.py");
      fs.writeFileSync(f, code, { encoding: "utf8", mode: 0o600 });
      result = await runSpawned("python3", ["-I", f], runDir, effectiveTimeout);
    } else if (language === "c" || language === "cpp") {
      const src = path.join(runDir, language === "cpp" ? "main.cpp" : "main.c");
      const bin = path.join(runDir, "app");
      fs.writeFileSync(src, code, { encoding: "utf8", mode: 0o600 });
      const comp = await runSpawned(language === "cpp" ? "g++" : "gcc", [src, "-O2", "-o", bin], runDir, effectiveTimeout);
      if (comp.exitCode !== 0) {
        result = { exitCode: comp.exitCode, output: "Compilation failed:\n" + comp.output };
      } else {
        result = await runSpawned(bin, [], runDir, effectiveTimeout);
      }
    } else if (language === "java") {
      const src = path.join(runDir, "Main.java");
      fs.writeFileSync(src, code, { encoding: "utf8", mode: 0o600 });
      const comp = await runSpawned("javac", ["-d", runDir, src], runDir, effectiveTimeout);
      if (comp.exitCode !== 0) {
        result = { exitCode: comp.exitCode, output: "Compilation failed:\n" + comp.output };
      } else {
        result = await runSpawned("java", ["-Xmx64m", "-cp", runDir, "Main"], runDir, effectiveTimeout);
      }
    } else if (language === "go") {
      const src = path.join(runDir, "main.go");
      const bin = path.join(runDir, "app");
      fs.writeFileSync(src, code, { encoding: "utf8", mode: 0o600 });
      const comp = await runSpawned("go", ["build", "-o", bin, src], runDir, effectiveTimeout);
      if (comp.exitCode !== 0) {
        result = { exitCode: comp.exitCode, output: "Compilation failed:\n" + comp.output };
      } else {
        result = await runSpawned(bin, [], runDir, effectiveTimeout);
      }
    } else {
      return res.status(400).json({ output: "Unsupported language.", exitCode: 1, error: true });
    }

    return res.json({
      output: result.output,
      exitCode: result.exitCode,
      error: result.exitCode !== 0,
    });
  } finally {
    activeCount = Math.max(0, activeCount - 1);
    try {
      fs.rmSync(runDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

app.listen(PORT, () => {
  console.log(`CodeSync isolated sandbox service listening on port ${PORT}`);
});
