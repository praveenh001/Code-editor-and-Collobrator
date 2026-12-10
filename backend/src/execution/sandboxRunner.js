const { spawn, execFile } = require("child_process");
const crypto = require("crypto");
const os = require("os");
const path = require("path");
const { config } = require("../config/env");
const { stageSingleCodeFileSecurely } = require("../security/filesystem");
const { sanitizeTerminalOutput } = require("../security/validation");

const EXECUTION_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 64 * 1024; // 64 KB
const MAX_GLOBAL_CONCURRENT_EXECUTIONS = 6;
const MAX_USER_CONCURRENT_EXECUTIONS = 1;
const SANDBOX_TMP_ROOT = path.join(os.tmpdir(), "codesync-sandbox");

const LANGUAGE_SPEC = {
  javascript: {
    fileName: "main.js",
    containerCmd: ["node", "/src/main.js"],
  },
  python: {
    fileName: "main.py",
    containerCmd: ["python3", "-I", "/src/main.py"],
  },
  c: {
    fileName: "main.c",
    containerCmd: [
      "sh",
      "-c",
      "gcc -O2 -Wall /src/main.c -o /work/app && exec /work/app",
    ],
  },
  cpp: {
    fileName: "main.cpp",
    containerCmd: [
      "sh",
      "-c",
      "g++ -O2 -Wall /src/main.cpp -o /work/app && exec /work/app",
    ],
  },
  java: {
    fileName: "Main.java",
    containerCmd: [
      "sh",
      "-c",
      "javac -d /work /src/Main.java && exec java -Xmx64m -cp /work Main",
    ],
  },
  go: {
    fileName: "main.go",
    containerCmd: [
      "sh",
      "-c",
      "GOCACHE=/work/gocache GOPROXY=off go build -o /work/app /src/main.go && exec /work/app",
    ],
  },
};

class SandboxRunner {
  constructor(options = {}) {
    this.executionMode = options.executionMode ?? config.executionMode;
    this.sandboxImage = options.sandboxImage ?? config.sandboxImage;
    this.sandboxServiceUrl = options.sandboxServiceUrl ?? config.sandboxServiceUrl;
    this.sandboxApiKey = options.sandboxApiKey ?? config.sandboxApiKey;
    this.activeGlobal = 0;
    this.activePerUser = new Map();
    this.dockerAvailable = null;
  }

  async checkDockerAvailable() {
    if (this.executionMode === "disabled" || this.executionMode === "remote") {
      return false;
    }
    return new Promise((resolve) => {
      execFile(
        "docker",
        ["info", "--format", "{{.ServerVersion}}"],
        {
          timeout: 3000,
          env: {
            PATH: process.env.PATH || "",
            SystemRoot: process.env.SystemRoot || "",
            DOCKER_HOST: process.env.DOCKER_HOST || "",
          },
        },
        (err) => {
          this.dockerAvailable = !err;
          resolve(!err);
        }
      );
    });
  }

  async resolveDriver() {
    if (this.executionMode === "disabled") return "disabled";
    if (this.executionMode === "remote") {
      return this.sandboxServiceUrl ? "remote" : "disabled";
    }
    if (this.executionMode === "docker") {
      const ok = await this.checkDockerAvailable();
      return ok ? "docker" : "disabled";
    }
    // "auto": try docker, then remote external sandbox, NEVER host child_process
    const dockerOk = await this.checkDockerAvailable();
    if (dockerOk) return "docker";
    if (this.sandboxServiceUrl) return "remote";
    return "disabled";
  }

  acquireSlot(userId) {
    if (this.activeGlobal >= MAX_GLOBAL_CONCURRENT_EXECUTIONS) {
      return {
        ok: false,
        status: 429,
        message: "Execution engine is busy. Please wait a few seconds and retry.",
      };
    }
    const userCount = this.activePerUser.get(userId) || 0;
    if (userCount >= MAX_USER_CONCURRENT_EXECUTIONS) {
      return {
        ok: false,
        status: 429,
        message: "You already have a code execution in progress. Please wait for it to finish.",
      };
    }
    this.activeGlobal++;
    this.activePerUser.set(userId, userCount + 1);
    return { ok: true };
  }

  releaseSlot(userId) {
    this.activeGlobal = Math.max(0, this.activeGlobal - 1);
    const cur = this.activePerUser.get(userId) || 0;
    if (cur <= 1) this.activePerUser.delete(userId);
    else this.activePerUser.set(userId, cur - 1);
  }

  async execute({ code, language, userId }) {
    const spec = LANGUAGE_SPEC[language];
    if (!spec) {
      return {
        status: 400,
        output: `Unsupported language: ${language}`,
        exitCode: 1,
        error: true,
      };
    }

    const driver = await this.resolveDriver();
    if (driver === "disabled") {
      return {
        status: 503,
        output:
          "Code execution is temporarily unavailable: no isolated sandbox runtime (Docker or external SANDBOX_SERVICE_URL) is configured on this server. Direct host execution is disabled for security.",
        exitCode: 1,
        error: true,
      };
    }

    const slot = this.acquireSlot(userId);
    if (!slot.ok) {
      return {
        status: slot.status,
        output: slot.message,
        exitCode: 1,
        error: true,
      };
    }

    try {
      if (driver === "docker") {
        return await this.executeInDocker({ code, language, spec });
      }
      return await this.executeRemote({ code, language });
    } finally {
      this.releaseSlot(userId);
    }
  }

  async executeInDocker({ code, spec }) {
    const staged = stageSingleCodeFileSecurely(SANDBOX_TMP_ROOT, spec.fileName, code);
    const containerName = `codesync-exec-${crypto.randomBytes(8).toString("hex")}`;

    // Hardened container isolation flags:
    // - non-root user 65534:65534
    // - no network, read-only rootfs, all Linux capabilities dropped, no-new-privileges
    // - strict CPU, RAM, PID, file size, and fd limits
    // - isolated read-only mount of staged single file directory at /src
    // - ephemeral tmpfs for /tmp and /work (exec allowed on /work for compiled binaries only)
    const dockerArgs = [
      "run",
      "--rm",
      "--init",
      "--name",
      containerName,
      "--network=none",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges:true",
      "--user=65534:65534",
      "--pids-limit=64",
      "--memory=128m",
      "--memory-swap=128m",
      "--cpus=0.5",
      "--ulimit",
      "nproc=64:64",
      "--ulimit",
      "nofile=64:64",
      "--ulimit",
      "fsize=1048576:1048576",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,nodev,size=16m",
      "--tmpfs",
      "/work:rw,exec,nosuid,nodev,size=32m",
      "-v",
      `${staged.runDir}:/src:ro`,
      "--workdir",
      "/work",
      "--env",
      "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      "--env",
      "HOME=/tmp",
      "--env",
      "TMPDIR=/tmp",
      this.sandboxImage,
      ...spec.containerCmd,
    ];

    return new Promise((resolve) => {
      let stdoutBuf = Buffer.alloc(0);
      let stderrBuf = Buffer.alloc(0);
      let outputTruncated = false;
      let timedOut = false;
      let settled = false;

      // Minimal host env passed to docker CLI (never pass app secrets!)
      const minimalEnv = {
        PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
        ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      };

      const proc = spawn("docker", dockerArgs, {
        shell: false,
        env: minimalEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const forceKillContainer = () => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        execFile("docker", ["rm", "-f", containerName], { timeout: 3000, env: minimalEnv }, () => {});
      };

      const done = (exitCode) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        staged.cleanup();

        const outStr = stdoutBuf.toString("utf8");
        const errStr = stderrBuf.toString("utf8");
        let combined = outStr + (errStr ? (outStr ? "\n" : "") + errStr : "");
        if (outputTruncated) {
          combined += "\n[Output truncated: exceeded 64 KB limit]";
        }
        if (timedOut) {
          combined += "\n[Execution timed out after 10 seconds]";
        }

        const sanitized = sanitizeTerminalOutput(combined, MAX_OUTPUT_BYTES);
        const codeNum = timedOut ? 1 : exitCode ?? 1;
        resolve({
          status: 200,
          output: sanitized,
          exitCode: codeNum,
          error: codeNum !== 0,
        });
      };

      const timer = setTimeout(() => {
        timedOut = true;
        forceKillContainer();
      }, EXECUTION_TIMEOUT_MS);

      const appendChunk = (existing, chunk) => {
        const total = stdoutBuf.length + stderrBuf.length;
        if (total >= MAX_OUTPUT_BYTES) {
          outputTruncated = true;
          forceKillContainer();
          return existing;
        }
        const remaining = MAX_OUTPUT_BYTES - total;
        if (chunk.length > remaining) {
          outputTruncated = true;
          forceKillContainer();
          return Buffer.concat([existing, chunk.subarray(0, remaining)]);
        }
        return Buffer.concat([existing, chunk]);
      };

      proc.stdout.on("data", (chunk) => {
        stdoutBuf = appendChunk(stdoutBuf, chunk);
      });

      proc.stderr.on("data", (chunk) => {
        stderrBuf = appendChunk(stderrBuf, chunk);
      });

      proc.on("error", () => {
        stderrBuf = Buffer.from("Sandbox container failed to start.", "utf8");
        done(1);
      });

      proc.on("close", (codeVal) => {
        done(codeVal);
      });
    });
  }

  async executeRemote({ code, language }) {
    const controller = new AbortController();
    // Allow extra margin for remote container cold-start while keeping code timeout at 10s
    const timer = setTimeout(() => controller.abort(), EXECUTION_TIMEOUT_MS + 35_000);

    try {
      const bodyStr = JSON.stringify({
        language,
        code,
        timeoutMs: EXECUTION_TIMEOUT_MS,
        maxOutputBytes: MAX_OUTPUT_BYTES,
      });
      const timestamp = String(Date.now());
      const headers = {
        "Content-Type": "application/json",
        "X-Sandbox-Timestamp": timestamp,
      };
      if (this.sandboxApiKey) {
        const signature = crypto
          .createHmac("sha256", this.sandboxApiKey)
          .update(`${timestamp}.${bodyStr}`)
          .digest("hex");
        headers["X-Sandbox-Signature"] = signature;
      }

      const response = await fetch(`${this.sandboxServiceUrl}/execute`, {
        method: "POST",
        headers,
        body: bodyStr,
        signal: controller.signal,
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        return {
          status: response.status >= 500 ? 502 : response.status,
          output: sanitizeTerminalOutput(
            typeof data.output === "string"
              ? data.output
              : "Isolated sandbox execution service rejected the request.",
            MAX_OUTPUT_BYTES
          ),
          exitCode: 1,
          error: true,
        };
      }

      const exitCode = typeof data.exitCode === "number" ? data.exitCode : 0;
      return {
        status: 200,
        output: sanitizeTerminalOutput(String(data.output || ""), MAX_OUTPUT_BYTES),
        exitCode,
        error: Boolean(data.error ?? exitCode !== 0),
      };
    } catch (err) {
      const timedOut = err && err.name === "AbortError";
      return {
        status: timedOut ? 408 : 502,
        output: timedOut
          ? "[Execution timed out]"
          : "Isolated execution service is unreachable.",
        exitCode: 1,
        error: true,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = {
  SandboxRunner,
  LANGUAGE_SPEC,
  EXECUTION_TIMEOUT_MS,
  MAX_OUTPUT_BYTES,
  MAX_GLOBAL_CONCURRENT_EXECUTIONS,
  MAX_USER_CONCURRENT_EXECUTIONS,
};
