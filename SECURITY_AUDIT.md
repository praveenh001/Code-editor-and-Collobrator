# CodeSync Security Audit Report

**Audit Scope:** Full-stack CodeSync application (`backend/` and `frontend/`)  
**Audit Date:** 2026-11-26  
**Methodology:** Manual line-by-line source code review, dependency vulnerability scanning (`npm audit`), configuration & deployment review, and Git repository inspection.

---

## Executive Summary

CodeSync currently runs with **no authentication**, **unsandboxed host-level remote code execution**, **predictable room identifiers**, **unvalidated Socket.IO & HTTP payloads**, **no rate limiting or resource quotas**, **prototype pollution risks in virtual filesystem state**, **missing HTTP security headers**, **sensitive-file sync exposure**, and **known vulnerable dependencies**.

| Severity | Confirmed Vulnerabilities | Potential Risks | Total |
| :--- | :---: | :---: | :---: |
| **Critical** | 4 | 0 | 4 |
| **High** | 9 | 1 | 10 |
| **Medium** | 8 | 2 | 10 |
| **Low** | 3 | 1 | 4 |

---

## Detailed Vulnerability Inventory

### Critical Severity

1. **Unauthenticated Remote Code Execution (RCE) Directly on Application Host**
   - **Location:** `backend/server.js:91-238` (`POST /api/execute`)
   - **Classification:** Confirmed Vulnerability (CWE-94 / CWE-78 / CWE-306)
   - **Description:** `POST /api/execute` accepts `{ code, language, roomId, socketId }` with zero authentication or room-membership verification and executes arbitrary user-supplied JavaScript (`node -e`), Python (`python3 -c`), C (`gcc` + direct host execution), C++ (`g++` + direct host execution), Java (`javac` + `java`), and Go (`go run`) directly via `child_process.spawn` on the main server host.
   - **Impact:** Complete server compromise, full read/write access to server filesystem and source code, theft of `process.env` secrets, outbound network pivoting, crypto-mining, and lateral movement. A 10-second `setTimeout` does not prevent fork bombs, memory exhaustion, or pre-timeout data exfiltration.

2. **Complete Lack of Authentication & Authorization on REST APIs**
   - **Location:** `backend/server.js:49-146` (`/api/rooms/create`, `/api/rooms/:roomId`, `/api/execute`)
   - **Classification:** Confirmed Vulnerability (CWE-306 / CWE-862)
   - **Description:** None of the Express endpoints require authentication, session tokens, or authorization checks. Any unauthenticated internet client can create unlimited rooms, probe room existence, and execute code in any existing room.

3. **Client-Supplied `socketId` & `roomId` Spoofing / Impersonation in `/api/execute`**
   - **Location:** `backend/server.js:92, 127-140`
   - **Classification:** Confirmed Vulnerability (CWE-290 / CWE-639)
   - **Description:** `/api/execute` trusts `req.body.roomId` and `req.body.socketId` without verifying that the caller owns that socket or belongs to that room. An attacker can supply a victim's `socketId` and `roomId` to broadcast arbitrary `code-executed` output attributed to the victim (`executedBy: runnerSocket.userName`).

4. **Host Hijacking Race Condition & Weak Room Access Control**
   - **Location:** `backend/server.js:50-78, 568-608`
   - **Classification:** Confirmed Vulnerability (CWE-284 / CWE-362)
   - **Description:** `POST /api/rooms/create` does not bind the room to its creator. Instead, whichever client emits `join-room` first (`if (!room.hostId)`) becomes the host and receives `hostToken`. Combined with predictable 8-char room IDs (`uuidv4().substring(0, 8)`), an attacker can hijack host privileges of newly created rooms before the legitimate creator joins.

---

### High Severity

5. **Predictable / Low-Entropy Room Identifiers & Unauthenticated Room Enumeration**
   - **Location:** `backend/server.js:51, 81-88`
   - **Classification:** Confirmed Vulnerability (CWE-330 / CWE-200)
   - **Description:** Room IDs are truncated to 8 hex characters (`uuidv4().substring(0, 8)`, 32 bits of entropy) and `GET /api/rooms/:roomId` has no authentication or rate limiting, enabling rapid brute-force enumeration of active rooms.

6. **No Socket.IO Connection Authentication, Origin Validation Beyond Basic CORS, or Payload Validation**
   - **Location:** `backend/server.js:23-29, 564-985`
   - **Classification:** Confirmed Vulnerability (CWE-306 / CWE-20)
   - **Description:** `io.on("connection")` accepts all connections without verifying session identity. Socket event handlers (`join-room`, `code-change`, `cursor-change`, `send-chat-message`, `create-file`, `create-folder`, `delete-item`, `rename-item`, `submit-proposal`, `review-proposal`, `kick-user`, `review-join`, `set-approval-mode`) lack schema validation, payload size limits, and string length bounds.

7. **Complete Absence of Rate Limiting and Denial-of-Service (DoS) Controls**
   - **Location:** `backend/server.js:37, 50-238, 564-1025`
   - **Classification:** Confirmed Vulnerability (CWE-770 / CWE-400)
   - **Description:** No HTTP rate limits, no per-user/per-IP Socket.IO event rate limits, no `express.json({ limit })` size cap (default 100kb, while Socket.IO `maxHttpBufferSize` defaults to 1 MB with no app-level quotas), no room count cap, no participant cap, no concurrent code execution cap, no stdout/stderr output cap (unbounded string concatenation `output += d.toString()`), and no workspace file count/size/depth limits.

8. **Prototype Pollution & Unsafe Key Indexing in Virtual Filesystem**
   - **Location:** `backend/server.js:244-265, 335-471, 725-735`; `frontend/src/App.tsx:273-303, 630-747`
   - **Classification:** Confirmed Vulnerability (CWE-1321)
   - **Description:** `roomFileSystem` uses plain `{}` objects (`files[fileName]`) and `isValidPath()` only checks `.` and `..` segments. Paths containing `__proto__`, `constructor`, `prototype`, backslashes (`..\`), URL-encoded traversal (`%2e%2e`), null bytes (`\0`), or control characters are not rejected. Sending `fileName: "__proto__"` or `constructor` can corrupt prototype lookups (`files[fileName]` returns `Object.prototype` truthy!) and break `Object.keys` / server checks.

9. **No Exclusion of Sensitive Files from Shared Workspace Sync**
   - **Location:** `backend/server.js:335-351, 882-905`; `frontend/src/utils/fileSystem.ts`
   - **Classification:** Confirmed Vulnerability (CWE-200 / CWE-538)
   - **Description:** Users can create and automatically sync `.env`, `.env.local`, `.pem`, `.key`, SSH keys (`id_rsa`), cloud credential files, and token files across all room participants without warning or default blocking.

10. **Host/Member Reconnection Tokens Never Expire, Never Rotate, and Are Not Session-Bound**
    - **Location:** `backend/server.js:58-60, 298, 520-525, 591-603, 656-657`; `frontend/src/App.tsx:28-33, 468-474`
    - **Classification:** Confirmed Vulnerability (CWE-613 / CWE-384)
    - **Description:** `hostToken` and `memberToken` are stored plaintext in server memory, never expire, never rotate upon reconnection, are not bound to an authenticated session or user identity, and are never invalidated on explicit logout/leave (only on kick).

11. **Missing HTTP Security Headers (`helmet`), HPP Protection, and Request Timeouts**
    - **Location:** `backend/server.js:12-38`
    - **Classification:** Confirmed Vulnerability (CWE-693 / CWE-16)
    - **Description:** No `helmet` middleware (no CSP, HSTS, `X-Content-Type-Options`, `X-Frame-Options` / `frame-ancestors`, `Referrer-Policy`), no `hpp` protection, no `server.requestTimeout` / `headersTimeout`, and `x-powered-by` header is enabled by default.

12. **No Room Deletion Capability & Stale Pending Joins / Proposals Persistence**
    - **Location:** `backend/server.js:40-42, 669-691, 1028-1045`
    - **Classification:** Confirmed Vulnerability (CWE-284 / CWE-400)
    - **Description:** Hosts cannot immediately delete a room and revoke all participant access/files; empty rooms persist for 5 minutes. `pendingJoins` and `proposals` have no maximum queue size or TTL, allowing memory exhaustion via join/proposal spam.

13. **Known Vulnerable Dependencies (High & Critical Advisories)**
    - **Location:** `backend/package.json`, `backend/package-lock.json`, `frontend/package.json`, `frontend/package-lock.json`
    - **Classification:** Confirmed Vulnerability (CWE-1104)
    - **Description:** `npm audit` reports critical and high vulnerabilities including `proxy-addr` (critical IP spoofing), `express`/`body-parser`/`path-to-regexp`/`qs` (DoS/ReDoS), `socket.io`/`engine.io`/`socket.io-parser`/`ws` (DoS & uninitialized memory disclosure), `tmp` (arbitrary file/symlink issue `<0.2.6`), `react-router`/`react-router-dom` (XSS/open redirect/DoS), `vite`/`rollup` (path traversal/fs deny bypass), and `shell-quote` (critical). Additionally, `frontend/package.json` includes unused backend packages (`express`, `cors`, `socket.io`, `nodemon`).

14. **Markdown Injection in Monaco Editor Hover Tooltip & Missing ZIP Filename Sanitization**
    - **Location:** `frontend/src/components/CodeEditor.tsx:124`; `frontend/src/utils/fileSystem.ts:94-134`
    - **Classification:** Potential Risk / Confirmed Weakness (CWE-79 / CWE-22)
    - **Description:** `CodeEditor.tsx:124` interpolates unescaped `cursor.userName` into `hoverMessage: { value: \`${cursor.userName} is here\` }`, which Monaco parses as Markdown. `downloadFolder` passes unvalidated names into `JSZip` and `a.download`.

---

### Medium Severity

15. **No Password / Passcode Hashing for Private Rooms**
    - **Location:** `backend/server.js:50-78, 568-627`
    - **Classification:** Confirmed Vulnerability (CWE-287)
    - **Description:** Rooms lack optional passcode protection; any user who obtains a room ID can queue a join request or join directly if they spoof `hostId` race. When passcode auth is supported, it must use `bcrypt` or `argon2id`.

16. **Verbose Error / Internal Details Leakage in `/api/execute` and Socket Error Handlers**
    - **Location:** `backend/server.js:164, 196, 216, 236`
    - **Classification:** Confirmed Vulnerability (CWE-209)
    - **Description:** Raw `err.message` from `spawn` and filesystem operations (containing host paths, compiler paths, OS details) is returned to clients.

17. **In-Memory-Only State Without Persistence, Retention Policy, or Backup Strategy**
    - **Location:** `backend/server.js:40-42`
    - **Classification:** Confirmed Architectural Risk (CWE-459 / Availability)
    - **Description:** Rooms, files, and sessions exist only in volatile Node.js `Map`s; a server restart loses all state, and there is no structured retention/TTL purge for inactive sessions or soft-deleted file recovery.

18. **External Links Missing `rel="noopener noreferrer"`**
    - **Location:** `frontend/src/components/LandingPage.tsx:305-308`
    - **Classification:** Confirmed Vulnerability (CWE-1022)
    - **Description:** External social links lack `rel="noopener noreferrer"`.

19. **Unvalidated Editor Theme & Socket Payloads on Frontend**
    - **Location:** `frontend/src/App.tsx:315-465, 1148-1157`; `frontend/src/components/CodeEditor.tsx:107-129`
    - **Classification:** Potential Risk (CWE-20)
    - **Description:** Frontend trusts incoming socket payloads (`files-sync`, `code-update`, `cursor-update`, `chat-message-receive`) without shape/bounds checks.

20. **Missing `.env.example`, Root `.gitignore`, and `backend/node_modules` Tracked in Git**
    - **Location:** Repository root; `git ls-files`
    - **Classification:** Confirmed Misconfiguration (CWE-200 / CWE-1188)
    - **Description:** There is no `.env.example` or root `.gitignore`. `backend/node_modules/` is tracked in Git history (`2b0b146`), risking accidental secret exposure and bloated deployments. (No `.env` file was found committed in Git history.)

21. **Missing CSP & Security Headers for Static Frontend Deployment**
    - **Location:** `frontend/public/static.json`, `frontend/index.html`
    - **Classification:** Confirmed Misconfiguration (CWE-693)
    - **Description:** `static.json` only configures SPA routing (`/** -> index.html`) with no HTTP security headers for static hosting on Render.

22. **Unsafe `requireApproval` Execution Bypass**
    - **Location:** `backend/server.js:91-146`; `frontend/src/App.tsx:956-973`
    - **Classification:** Confirmed Vulnerability (CWE-284)
    - **Description:** Even when a host enables `requireApproval` (restricted editing mode), non-host participants can still invoke `/api/execute` with arbitrary unapproved code payloads.

---

### Low Severity

23. **Browser Console Logging of Connection/Error Metadata & `alert()` on Kick**
    - **Location:** `frontend/src/App.tsx:400, 426, 780, 814`; `frontend/src/hooks/useSocket.ts:36-56`
    - **Classification:** Confirmed Weakness (CWE-532)
    - **Description:** Console statements log raw error objects in production builds; `alert()` blocks the main thread when kicked.

24. **Missing Input Length Constraints in UI (`RoomManager`, `RoomChat`, `FileExplorer`)**
    - **Location:** `frontend/src/components/RoomManager.tsx`, `RoomChat.tsx`, `FileExplorer.tsx`
    - **Classification:** Confirmed Weakness (CWE-20)
    - **Description:** Inputs lack `maxLength` attributes and client-side validation feedback matching backend limits.

25. **Missing Graceful Shutdown & Cleanup of Temp Directories / Child Processes**
    - **Location:** `backend/server.js:1047-1051`
    - **Classification:** Potential Risk (CWE-404)
    - **Description:** No `SIGTERM`/`SIGINT` handler to close HTTP/Socket.IO servers, clear timers, or flush persistent storage cleanly during Render zero-downtime deploys.
