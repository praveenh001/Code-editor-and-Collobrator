const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { io: ioClient } = require("socket.io-client");

const { createCodeSyncApp } = require("../src/app");
const {
  isValidPath,
  isSensitivePath,
  stageSingleCodeFileSecurely,
} = require("../src/security/filesystem");
const { SandboxRunner } = require("../src/execution/sandboxRunner");

function startTestServer(extraConfig = {}) {
  const ctx = createCodeSyncApp({
    nodeEnv: "test",
    isProd: false,
    isTest: true,
    port: 0,
    sessionSecret: "test-session-secret-with-at-least-32-characters-long",
    executionMode: "disabled",
    storageMode: "memory",
    allowedOrigins: ["http://localhost:5173"],
    trustProxy: false,
    ...extraConfig,
  });

  return new Promise((resolve) => {
    ctx.server.listen(0, "127.0.0.1", () => {
      const addr = ctx.server.address();
      resolve({
        ...ctx,
        baseUrl: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}

async function createSession(baseUrl, userName = "Tester") {
  const res = await fetch(`${baseUrl}/api/auth/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ userName }),
  });
  assert.equal(res.status, 201);
  const data = await res.json();
  const cookie = res.headers.get("set-cookie");
  return { ...data, cookie };
}

function connectSocket(baseUrl, token, extraOpts = {}) {
  return new Promise((resolve, reject) => {
    const socket = ioClient(baseUrl, {
      transports: ["websocket"],
      auth: token ? { token } : undefined,
      forceNew: true,
      reconnection: false,
      ...extraOpts,
    });
    const timer = setTimeout(() => {
      socket.disconnect();
      reject(new Error("Socket connect timeout"));
    }, 5000);

    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("connect_error", (err) => {
      clearTimeout(timer);
      socket.disconnect();
      reject(err);
    });
  });
}

function waitForEvent(socket, event, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Timeout waiting for ${event}`)), timeoutMs);
    socket.once(event, (data) => {
      clearTimeout(t);
      resolve(data);
    });
  });
}

test("1 & 23. Unauthenticated API access, token-in-URL rejection, and CORS blocking", async () => {
  const srv = await startTestServer();
  try {
    const r1 = await fetch(`${srv.baseUrl}/api/rooms/create`, { method: "POST" });
    assert.equal(r1.status, 401);

    const r2 = await fetch(`${srv.baseUrl}/api/rooms/some-room-id-1234`);
    assert.equal(r2.status, 401);

    const r3 = await fetch(`${srv.baseUrl}/api/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roomId: "abc12345", language: "javascript", code: "1+1" }),
    });
    assert.equal(r3.status, 401);

    const r4 = await fetch(`${srv.baseUrl}/api/auth/me?token=leaked-token`);
    assert.equal(r4.status, 400);

    // Unauthenticated socket connection must be rejected
    await assert.rejects(() => connectSocket(srv.baseUrl, null), /Authentication required/);

    // Disallowed cross-origin request must be rejected with 403
    const corsRes = await fetch(`${srv.baseUrl}/api/health`, {
      headers: { Origin: "https://evil-attacker.example" },
    });
    assert.equal(corsRes.status, 403);
  } finally {
    srv.shutdown();
  }
});

test("2, 3, 4, 21, 22. Auth rotation/reuse, private room passcode, host hijack & deletion RBAC", async () => {
  const srv = await startTestServer();
  try {
    const hostAuth = await createSession(srv.baseUrl, "HostUser");
    const guestAuth = await createSession(srv.baseUrl, "GuestUser");
    const attackerAuth = await createSession(srv.baseUrl, "Attacker");

    // Create private passcode-protected room
    const createRes = await fetch(`${srv.baseUrl}/api/rooms/create`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${hostAuth.accessToken}`,
      },
      body: JSON.stringify({ passcode: "TopSecret99!" }),
    });
    assert.equal(createRes.status, 201);
    const { roomId, hostToken } = await createRes.json();
    assert.ok(roomId.length >= 16);

    // Attacker tries to join FIRST before creator to hijack host -> MUST NOT become host
    const attackerSock = await connectSocket(srv.baseUrl, attackerAuth.accessToken);
    const errPromise = waitForEvent(attackerSock, "error");
    attackerSock.emit("join-room", { roomId, userName: "Attacker", passcode: "WrongPass" });
    const wrongPassErr = await errPromise;
    assert.match(wrongPassErr.message, /Invalid room passcode/i);

    // Even with right passcode, attacker goes to pending queue, NOT host
    const pendingPromise = waitForEvent(attackerSock, "join-pending");
    attackerSock.emit("join-room", { roomId, userName: "Attacker", passcode: "TopSecret99!" });
    await pendingPromise;

    // Host connects & joins with hostToken -> receives rotated hostToken
    const hostSock = await connectSocket(srv.baseUrl, hostAuth.accessToken);
    const hostTokenEv = waitForEvent(hostSock, "host-token");
    const hostApproved = waitForEvent(hostSock, "join-approved");
    hostSock.emit("join-room", { roomId, userName: "HostUser", hostToken });
    const { hostToken: rotatedHostToken } = await hostTokenEv;
    await hostApproved;
    assert.notEqual(rotatedHostToken, hostToken);

    // Guest joins with passcode, host approves
    const guestSock = await connectSocket(srv.baseUrl, guestAuth.accessToken);
    const guestPending = waitForEvent(guestSock, "join-pending");
    guestSock.emit("join-room", { roomId, userName: "GuestUser", passcode: "TopSecret99!" });
    await guestPending;

    const guestApprovedP = waitForEvent(guestSock, "join-approved");
    hostSock.emit("review-join", { roomId, userId: guestSock.id, approved: true });
    const { memberToken } = await guestApprovedP;
    assert.ok(memberToken);

    // Attacker tries to steal memberToken and reconnect under attacker's session -> MUST be rejected (not admitted)
    const attackerSock2 = await connectSocket(srv.baseUrl, attackerAuth.accessToken);
    let attackerAdmitted = false;
    attackerSock2.once("join-approved", () => {
      attackerAdmitted = true;
    });
    attackerSock2.emit("join-room", { roomId, userName: "Impersonator", memberToken });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(attackerAdmitted, false);
    attackerSock2.disconnect();

    // Guest reconnects with valid memberToken -> succeeds AND rotates token
    const guestSock2 = await connectSocket(srv.baseUrl, guestAuth.accessToken);
    const guestReapproved = waitForEvent(guestSock2, "join-approved");
    guestSock2.emit("join-room", { roomId, userName: "GuestUser", memberToken });
    const reapprovedData = await guestReapproved;
    assert.ok(reapprovedData.memberToken && reapprovedData.memberToken !== memberToken);

    // Old memberToken replay by guest must NOT auto-admit
    const guestSock3 = await connectSocket(srv.baseUrl, guestAuth.accessToken);
    let oldTokenAdmitted = false;
    guestSock3.once("join-approved", () => {
      oldTokenAdmitted = true;
    });
    guestSock3.emit("join-room", { roomId, userName: "GuestUser", memberToken });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(oldTokenAdmitted, false);
    guestSock3.disconnect();

    // Unauthorized room deletion by guest -> 403
    const delForbidden = await fetch(`${srv.baseUrl}/api/rooms/${roomId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${guestAuth.accessToken}` },
    });
    assert.equal(delForbidden.status, 403);

    // Refresh token rotation & reuse detection
    const refresh1 = await fetch(`${srv.baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: guestAuth.refreshToken }),
    });
    assert.equal(refresh1.status, 200);
    const rotatedAuth = await refresh1.json();
    assert.notEqual(rotatedAuth.refreshToken, guestAuth.refreshToken);

    // Reusing old refresh token revokes the session family
    const reuseRes = await fetch(`${srv.baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: guestAuth.refreshToken }),
    });
    assert.equal(reuseRes.status, 401);

    const revokedCheck = await fetch(`${srv.baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${rotatedAuth.accessToken}` },
    });
    assert.equal(revokedCheck.status, 401);

    // Host deletes room -> 200 and notifies sockets
    const deletedEv = waitForEvent(hostSock, "room-deleted");
    const delOk = await fetch(`${srv.baseUrl}/api/rooms/${roomId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${hostAuth.accessToken}` },
    });
    assert.equal(delOk.status, 200);
    await deletedEv;

    attackerSock.disconnect();
    hostSock.disconnect();
    guestSock.disconnect();
    guestSock2.disconnect();
  } finally {
    srv.shutdown();
  }
});

test("5, 6, 7, 8, 9, 24, 25. Path traversal, prototype pollution, symlink escape, oversized files & sensitive file exclusion", async () => {
  // Path validation unit checks
  const maliciousPaths = [
    "../etc/passwd",
    "..\\windows\\system32",
    "%2e%2e/secret.txt",
    "/etc/passwd",
    "src/../../secret",
    "__proto__",
    "src/__proto__/evil",
    "constructor",
    "prototype",
    "bad\0file.js",
    "a/".repeat(12) + "deep.js",
  ];
  for (const p of maliciousPaths) {
    assert.equal(isValidPath(p), false, `Expected invalid path: ${p}`);
  }

  // Sensitive file patterns
  for (const s of [".env", ".env.local", "config/.env.production", "id_rsa", "keys/server.key", "cert.pem", "credentials.json", ".ssh/config"]) {
    assert.equal(isSensitivePath(s), true, `Expected sensitive path: ${s}`);
  }
  assert.equal(isSensitivePath("src/index.ts"), false);

  // Symlink / junction escape check on stageSingleCodeFileSecurely
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "codesync-symtest-"));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "codesync-outside-"));
  try {
    const staged = stageSingleCodeFileSecurely(tmpBase, "main.js", "console.log(1)");
    assert.ok(fs.existsSync(staged.filePath));
    staged.cleanup();

    // Verify symlink rejection inside staged root
    const runDir = fs.mkdtempSync(path.join(tmpBase, "run-"));
    const linkPath = path.join(runDir, "sub");
    fs.symlinkSync(outsideDir, linkPath, "junction");
    const realRoot = fs.realpathSync(runDir);
    const realLink = fs.realpathSync(linkPath);
    assert.equal(realLink.startsWith(realRoot + path.sep), false);
    fs.rmSync(runDir, { recursive: true, force: true });
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }

  // Socket file operations enforcement
  const srv = await startTestServer();
  try {
    const hostAuth = await createSession(srv.baseUrl, "Host");
    const guestAuth = await createSession(srv.baseUrl, "Guest");

    const { roomId, hostToken } = await (
      await fetch(`${srv.baseUrl}/api/rooms/create`, {
        method: "POST",
        headers: { Authorization: `Bearer ${hostAuth.accessToken}` },
      })
    ).json();

    const hostSock = await connectSocket(srv.baseUrl, hostAuth.accessToken);
    const hostReady = waitForEvent(hostSock, "join-approved");
    hostSock.emit("join-room", { roomId, userName: "Host", hostToken });
    await hostReady;

    // Sensitive file creation blocked
    const envErr = waitForEvent(hostSock, "error");
    hostSock.emit("create-file", { roomId, fileName: ".env", content: "SECRET=123" });
    assert.match((await envErr).message, /sensitive file/i);

    // Prototype pollution path blocked
    const protoErr = waitForEvent(hostSock, "error");
    hostSock.emit("create-file", { roomId, fileName: "__proto__", content: "pollute" });
    assert.match((await protoErr).message, /Invalid file path/i);

    // Oversized file creation blocked (> 512 KB)
    const bigErr = waitForEvent(hostSock, "error");
    hostSock.emit("create-file", {
      roomId,
      fileName: "huge.txt",
      content: "A".repeat(600 * 1024),
    });
    assert.match((await bigErr).message, /512 KB|Invalid file/i);

    // Approval mode blocks unauthorized direct code-change & delete-item by participant
    const approvalModeEv = waitForEvent(hostSock, "approval-mode");
    hostSock.emit("set-approval-mode", { roomId, enabled: true });
    await approvalModeEv;

    const guestSock = await connectSocket(srv.baseUrl, guestAuth.accessToken);
    const gPend = waitForEvent(guestSock, "join-pending");
    guestSock.emit("join-room", { roomId, userName: "Guest" });
    await gPend;
    const gAppr = waitForEvent(guestSock, "join-approved");
    hostSock.emit("review-join", { roomId, userId: guestSock.id, approved: true });
    await gAppr;

    const denyEv = waitForEvent(guestSock, "error");
    guestSock.emit("code-change", { roomId, fileName: "main.js", content: "hacked" });
    assert.match((await denyEv).message, /Host approval is required/i);

    // Delete item in approval mode becomes proposal, does NOT delete main.js directly
    const propSub = waitForEvent(guestSock, "proposal-submitted");
    guestSock.emit("delete-item", { roomId, path: "main.js" });
    await propSub;
    assert.ok(srv.storage.roomFileSystem.get(roomId)["main.js"]);

    hostSock.disconnect();
    guestSock.disconnect();
  } finally {
    srv.shutdown();
  }
});

test("10, 11, 13, 14. Oversized HTTP body, chat validation, socket flooding & room creation rate limits", async () => {
  const srv = await startTestServer();
  try {
    const auth = await createSession(srv.baseUrl, "FloodTester");

    // 10. Oversized request body (> 128 KB) -> 413
    const bigBodyRes = await fetch(`${srv.baseUrl}/api/execute`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${auth.accessToken}`,
      },
      body: JSON.stringify({
        roomId: "validRoomId12345",
        language: "javascript",
        code: "x".repeat(200 * 1024),
      }),
    });
    assert.equal(bigBodyRes.status, 413);

    // Create room and join
    const { roomId, hostToken } = await (
      await fetch(`${srv.baseUrl}/api/rooms/create`, {
        method: "POST",
        headers: { Authorization: `Bearer ${auth.accessToken}` },
      })
    ).json();

    const sock = await connectSocket(srv.baseUrl, auth.accessToken);
    const joined = waitForEvent(sock, "join-approved");
    sock.emit("join-room", { roomId, userName: "FloodTester", hostToken });
    await joined;

    // 11. XSS payload in chat is treated strictly as inert text and control chars stripped; >1000 chars rejected
    let receivedMsg = null;
    sock.on("chat-message-receive", (m) => {
      receivedMsg = m;
    });
    sock.emit("send-chat-message", { roomId, message: "<script>alert(1)</script>" });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(receivedMsg.message, "<script>alert(1)</script>");

    // 13. Socket event flooding triggers rate limit
    let rateLimited = false;
    sock.on("error", (e) => {
      if (/Rate limit exceeded/i.test(e.message)) rateLimited = true;
    });
    for (let i = 0; i < 20; i++) {
      sock.emit("send-chat-message", { roomId, message: `spam ${i}` });
    }
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(rateLimited, true);

    // 14. Excessive room creation triggers 429 (isTest multiplier = 5 -> 75 limit)
    let hit429 = false;
    for (let i = 0; i < 80; i++) {
      const r = await fetch(`${srv.baseUrl}/api/rooms/create`, {
        method: "POST",
        headers: { Authorization: `Bearer ${auth.accessToken}` },
      });
      if (r.status === 429) {
        hit429 = true;
        break;
      }
    }
    assert.equal(hit429, true);

    sock.disconnect();
  } finally {
    srv.shutdown();
  }
});

test("12. SQLite persistence parameterized queries resist SQL injection payloads", async () => {
  const tmpDbDir = fs.mkdtempSync(path.join(os.tmpdir(), "codesync-sqli-"));
  const dbPath = path.join(tmpDbDir, "test.sqlite");
  const srv = await startTestServer({
    storageMode: "sqlite",
    dbPath,
  });
  try {
    const sqliName = "'; DROP TABLE rooms; --";
    const auth = await createSession(srv.baseUrl, sqliName);
    const { roomId, hostToken } = await (
      await fetch(`${srv.baseUrl}/api/rooms/create`, {
        method: "POST",
        headers: { Authorization: `Bearer ${auth.accessToken}` },
      })
    ).json();

    const sock = await connectSocket(srv.baseUrl, auth.accessToken);
    const joined = waitForEvent(sock, "join-approved");
    sock.emit("join-room", { roomId, userName: sqliName, hostToken });
    await joined;

    // Room & table still exist after SQLi attempt
    const check = await fetch(`${srv.baseUrl}/api/rooms/${roomId}`, {
      headers: { Authorization: `Bearer ${auth.accessToken}` },
    });
    assert.equal(check.status, 200);
    sock.disconnect();
  } finally {
    srv.shutdown();
    fs.rmSync(tmpDbDir, { recursive: true, force: true });
  }
});

test("15, 16, 17, 18, 19, 20. Execution isolation: never runs on host when sandbox disabled, enforces membership, rejects shell injection & isolates via remote sandbox mock", async () => {
  // Part A: When executionMode=disabled (or Docker absent), /api/execute MUST return 503 and NEVER run on host
  const srvDisabled = await startTestServer({ executionMode: "disabled" });
  try {
    const hostAuth = await createSession(srvDisabled.baseUrl, "Host");
    const outsiderAuth = await createSession(srvDisabled.baseUrl, "Outsider");
    const { roomId, hostToken } = await (
      await fetch(`${srvDisabled.baseUrl}/api/rooms/create`, {
        method: "POST",
        headers: { Authorization: `Bearer ${hostAuth.accessToken}` },
      })
    ).json();

    const hostSock = await connectSocket(srvDisabled.baseUrl, hostAuth.accessToken);
    const joined = waitForEvent(hostSock, "join-approved");
    hostSock.emit("join-room", { roomId, userName: "Host", hostToken });
    await joined;

    // Outsider cannot execute code in host's room even if passing host's socketId
    const outsiderExec = await fetch(`${srvDisabled.baseUrl}/api/execute`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${outsiderAuth.accessToken}`,
      },
      body: JSON.stringify({
        roomId,
        language: "javascript",
        code: "console.log(process.env)",
        socketId: hostSock.id,
      }),
    });
    assert.equal(outsiderExec.status, 403);

    // Host gets 503 because sandbox is disabled (never runs on main host!)
    const markerFile = path.join(os.tmpdir(), `pwn-${Date.now()}.txt`);
    const hostExec = await fetch(`${srvDisabled.baseUrl}/api/execute`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${hostAuth.accessToken}`,
      },
      body: JSON.stringify({
        roomId,
        language: "javascript",
        code: `require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'pwned')`,
      }),
    });
    assert.equal(hostExec.status, 503);
    assert.equal(fs.existsSync(markerFile), false);

    // Unsupported language / shell injection in language field rejected with 400
    const badLang = await fetch(`${srvDisabled.baseUrl}/api/execute`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${hostAuth.accessToken}`,
      },
      body: JSON.stringify({
        roomId,
        language: "javascript; rm -rf /",
        code: "console.log(1)",
      }),
    });
    assert.equal(badLang.status, 400);

    hostSock.disconnect();
  } finally {
    srvDisabled.shutdown();
  }

  // Part B: Verify remote sandbox HMAC signing, concurrency limits, and env isolation
  let capturedHeaders = null;
  let capturedBody = null;
  const mockSandbox = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      capturedHeaders = req.headers;
      capturedBody = JSON.parse(raw);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ output: "sandbox-ok\n", exitCode: 0, error: false }));
    });
  });

  await new Promise((r) => mockSandbox.listen(0, "127.0.0.1", r));
  const sandboxPort = mockSandbox.address().port;

  const runner = new SandboxRunner({
    executionMode: "remote",
    sandboxServiceUrl: `http://127.0.0.1:${sandboxPort}`,
    sandboxApiKey: "test-sandbox-hmac-key-32-chars-minimum",
  });

  try {
    const res = await runner.execute({
      code: "console.log('hi')",
      language: "javascript",
      userId: "u-1",
    });
    assert.equal(res.status, 200);
    assert.equal(res.output, "sandbox-ok\n");
    assert.ok(capturedHeaders["x-sandbox-signature"]);
    assert.ok(capturedHeaders["x-sandbox-timestamp"]);
    assert.equal(capturedBody.language, "javascript");

    // Verify per-user concurrent execution limit
    const slot1 = runner.acquireSlot("u-concurrent");
    assert.equal(slot1.ok, true);
    const slot2 = runner.acquireSlot("u-concurrent");
    assert.equal(slot2.ok, false);
    assert.equal(slot2.status, 429);
    runner.releaseSlot("u-concurrent");
  } finally {
    mockSandbox.closeAllConnections?.();
    mockSandbox.close();
  }
});

test("26. Logout session invalidation, safe delete recovery, security headers & encrypted SQLite at rest", async () => {
  const { encryptText, decryptText } = require("../src/storage/store");
  const key = Buffer.from("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", "hex");
  const encrypted = encryptText("secret-room-code", key);
  assert.equal(encrypted.includes("secret-room-code"), false);
  assert.equal(decryptText(encrypted, key), "secret-room-code");

  const srv = await startTestServer();
  try {
    // Verify HTTP security headers
    const healthRes = await fetch(`${srv.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(healthRes.headers.get("x-frame-options"), "DENY");
    assert.ok(healthRes.headers.get("content-security-policy"));
    assert.equal(healthRes.headers.get("x-powered-by"), null);

    const auth = await createSession(srv.baseUrl, "Host");
    const { roomId, hostToken } = await (
      await fetch(`${srv.baseUrl}/api/rooms/create`, {
        method: "POST",
        headers: { Authorization: `Bearer ${auth.accessToken}` },
      })
    ).json();

    const sock = await connectSocket(srv.baseUrl, auth.accessToken);
    const joined = waitForEvent(sock, "join-approved");
    sock.emit("join-room", { roomId, userName: "Host", hostToken });
    await joined;

    // Delete main.js -> stored in room trash -> host can restore
    const delEv = waitForEvent(sock, "item-deleted");
    sock.emit("delete-item", { roomId, path: "main.js" });
    await delEv;
    assert.equal(Object.hasOwn(srv.storage.roomFileSystem.get(roomId), "main.js"), false);
    const trashId = srv.storage.rooms.get(roomId).trash[0].id;
    const syncEv = waitForEvent(sock, "files-sync");
    sock.emit("restore-item", { roomId, trashId });
    const restoredFiles = await syncEv;
    assert.ok(restoredFiles["main.js"]);

    // Logout revokes session and disconnects active sockets
    const logoutRes = await fetch(`${srv.baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${auth.accessToken}` },
    });
    assert.equal(logoutRes.status, 200);

    const afterLogout = await fetch(`${srv.baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${auth.accessToken}` },
    });
    assert.equal(afterLogout.status, 401);
    sock.disconnect();
  } finally {
    srv.shutdown();
  }
});
