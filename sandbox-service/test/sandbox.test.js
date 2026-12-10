const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { spawn } = require("child_process");
const path = require("path");

function startSandboxProcess(port, apiKey) {
  return new Promise((resolve, reject) => {
    const proc = spawn("node", [path.resolve(__dirname, "../server.js")], {
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot || "",
        NODE_ENV: "production",
        PORT: String(port),
        SANDBOX_API_KEY: apiKey,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => reject(new Error("Sandbox start timeout")), 5000);
    proc.stdout.on("data", (d) => {
      if (d.toString().includes("listening on port")) {
        clearTimeout(timer);
        resolve(proc);
      }
    });
    proc.stderr.on("data", (d) => {
      // surface startup failures quickly
      if (d.toString().includes("Error")) {
        clearTimeout(timer);
        reject(new Error(d.toString()));
      }
    });
  });
}

test("Sandbox service enforces HMAC authentication, timeout on infinite loop, output truncation, and env stripping", async () => {
  const port = 4199;
  const apiKey = "sandbox-test-hmac-secret-key-at-least-32-chars";
  const proc = await startSandboxProcess(port, apiKey);
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthenticated / missing HMAC rejected
    const unauth = await fetch(`${baseUrl}/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ language: "javascript", code: "console.log(1)" }),
    });
    assert.equal(unauth.status, 401);

    // 2. Forged HMAC rejected
    const badSig = await fetch(`${baseUrl}/execute`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Sandbox-Timestamp": String(Date.now()),
        "X-Sandbox-Signature": "0".repeat(64),
      },
      body: JSON.stringify({ language: "javascript", code: "console.log(1)" }),
    });
    assert.equal(badSig.status, 403);

    const signedExec = async (payload) => {
      const bodyStr = JSON.stringify(payload);
      const ts = String(Date.now());
      const sig = crypto
        .createHmac("sha256", apiKey)
        .update(`${ts}.${bodyStr}`)
        .digest("hex");
      const res = await fetch(`${baseUrl}/execute`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Sandbox-Timestamp": ts,
          "X-Sandbox-Signature": sig,
        },
        body: bodyStr,
      });
      return res.json();
    };

    // 3. Env var stripping: SANDBOX_API_KEY must NOT be visible to executed code
    const envRes = await signedExec({
      language: "javascript",
      code: "console.log(JSON.stringify(process.env))",
    });
    assert.equal(envRes.exitCode, 0);
    assert.equal(envRes.output.includes(apiKey), false);

    // 4. Infinite loop terminated by timeout
    const loopRes = await signedExec({
      language: "javascript",
      code: "while (true) {}",
      timeoutMs: 1000,
    });
    assert.equal(loopRes.error, true);
    assert.match(loopRes.output, /timed out/i);

    // 5. Output flooding truncated at 64 KB
    const floodRes = await signedExec({
      language: "javascript",
      code: "console.log('X'.repeat(128 * 1024))",
    });
    assert.match(floodRes.output, /Output truncated/i);
    assert.ok(Buffer.byteLength(floodRes.output, "utf8") < 70 * 1024);
  } finally {
    proc.kill();
  }
});
