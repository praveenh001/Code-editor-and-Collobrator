# CodeSync Security Fixes Implemented

This document details all implemented security controls, modified source files, and newly added security modules.

---

## 1. Environment & Secrets Security
- **[backend/src/config/env.js](backend/src/config/env.js):** Validates all environment variables with Zod at startup. Requires `SESSION_SECRET` ($\ge 32$ chars) in production and generates an ephemeral random per-process secret in development/test if unset (zero hardcoded secrets). Validates `SANDBOX_SERVICE_URL` protocol and `DATA_ENCRYPTION_KEY` (32-byte hex).
- **[.env.example](.env.example):** Added safe placeholder environment template for backend and frontend.
- **[.gitignore](.gitignore):** Added root `.gitignore` excluding `.env`, `.env.*` (except `.env.example`), `node_modules/`, `dist/`, `data/`, `*.sqlite*`, keys/certs, and logs.

## 2. Authentication, Sessions & Authorization (RBAC)
- **[backend/src/security/auth.js](backend/src/security/auth.js):**
  - Implemented cryptographic HMAC-SHA256 signed access tokens (15-minute TTL), refresh tokens (stored hashed with SHA-256 server-side and rotated on every refresh with reuse detection that revokes the session family), and `HttpOnly` session cookies (`codesync_sid`, `SameSite=None; Secure` in production, `SameSite=Lax` in dev).
  - Enforced 12-hour absolute session TTL and 2-hour idle inactivity expiration with periodic cleanup.
  - Prevented session fixation by invalidating any prior session on `POST /api/auth/session`.
  - Implemented `POST /api/auth/logout` to revoke sessions, disconnect active sockets, and purge room tokens.
  - Rejected authentication tokens passed in URL query strings for both HTTP and Socket.IO.
- **[backend/src/app.js](backend/src/app.js):**
  - Protected `POST /api/rooms/create`, `GET /api/rooms/:roomId`, `DELETE /api/rooms/:roomId`, `POST /api/execute`, `POST /api/auth/logout`, `GET /api/auth/me`, and all Socket.IO connections (`io.use(auth.authenticateSocket)`).
  - Bound room ownership (`creatorUserId`, `hostUserId`) to server-verified session `userId`, eliminating the host-hijacking race condition.
  - Hashed room passcodes with `bcryptjs` (cost factor 12) for private rooms.
  - Hashed `hostToken` and `memberToken` (SHA-256), bound `memberToken` to `userId` with 12-hour expiration, and rotated tokens on every reconnect.
  - Added host-only `DELETE /api/rooms/:roomId` and `delete-room` Socket.IO event.

## 3. Isolated Code Execution Engine (Critical Fix)
- **[backend/src/execution/sandboxRunner.js](backend/src/execution/sandboxRunner.js):**
  - **Eliminated direct host `child_process` execution** of user code.
  - Implemented two isolated drivers:
    1. **Docker Sandbox Driver (`docker`):** Executes user code inside ephemeral non-root (`65534:65534`) containers with `--network=none`, `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--pids-limit=64`, `--memory=128m`, `--memory-swap=128m`, `--cpus=0.5`, `--ulimit` (`nproc=64`, `nofile=64`, `fsize=1048576`), isolated `/tmp` and `/work` tmpfs mounts, read-only single-file mount at `/src`, minimal environment variables, 10s wall-clock timeout, 64 KB output cap, and forced `docker rm -f` cleanup.
    2. **External Sandbox Microservice Driver (`remote`):** Calls an isolated container service (`SANDBOX_SERVICE_URL`) authenticated with HMAC-SHA256 (`X-Sandbox-Signature`) and replay-window timestamp (`X-Sandbox-Timestamp`).
  - Fail-closed behavior: when neither Docker nor `SANDBOX_SERVICE_URL` is available (`disabled`), returns HTTP `503` and **never** falls back to host execution.
  - Enforced strict language allowlist (`javascript`, `python`, `c`, `cpp`, `java`, `go`), 64 KB code limit, global concurrency cap (6), per-user concurrency cap (1), and verified actual room membership via session `userId` (ignoring client `socketId`).
  - When `requireApproval` is active, non-hosts can only execute code matching an approved room file.
- **[sandbox/Dockerfile](sandbox/Dockerfile)** & **[sandbox-service/](sandbox-service/server.js):** Created hardened multi-runtime Docker image and standalone isolated runner microservice.

## 4. Filesystem & Virtual Workspace Security
- **[backend/src/security/filesystem.js](backend/src/security/filesystem.js):**
  - Validated all paths against traversal (`..`, `.`), encoded traversal (`%2e`, `%2f`, `%5c`), null bytes, control chars, Windows reserved chars, prototype-pollution keys (`__proto__`, `constructor`, `prototype`), max segment length (100), max path length (260), and max folder depth (10).
  - Used `Object.create(null)` and `Object.hasOwn()` for room filesystems.
  - Enforced 512 KB per-file limit, 5 MB workspace storage limit, and 100 items per room.
  - Blocked sensitive files/folders (`.env`, `.env.*`, `*.pem`, `*.key`, `id_rsa*`, `credentials*`, `.ssh`, `.aws`, `.git`, etc.) from automatic room sync by default, with explicit host-only allowlist (`set-sensitive-allowlist`).
  - Added bounded soft-delete recovery (`room.trash`, up to 20 items / 15m TTL) and host-only `restore-item`.
  - Implemented `stageSingleCodeFileSecurely()` using canonical `fs.realpathSync`, `lstatSync` symlink rejection, and exclusive `O_CREAT | O_EXCL` atomic file creation.

## 5. API, Socket.IO, DoS & Persistence Hardening
- **[backend/src/security/validation.js](backend/src/security/validation.js):** Zod schemas for every REST endpoint and Socket.IO event; terminal ANSI/control-char sanitization; log-injection sanitization (`escapeForLog`).
- **[backend/src/security/rateLimiter.js](backend/src/security/rateLimiter.js):** `express-rate-limit` per-IP and per-user HTTP limiters + `SlidingWindowRateLimiter` for every Socket.IO event + per-IP (15) and per-user (5) socket connection limits.
- **[backend/src/storage/store.js](backend/src/storage/store.js):** Added optional SQLite persistence (`node:sqlite`) using strictly parameterized prepared statements, 24-hour room retention cleanup, and optional AES-256-GCM encryption at rest (`DATA_ENCRYPTION_KEY`).
- **[backend/src/app.js](backend/src/app.js) & [backend/server.js](backend/server.js):** Configured `helmet` (CSP, HSTS, `X-Frame-Options: DENY`, `Referrer-Policy`, `noSniff`), `hpp`, strict CORS allowlist, `128kb` JSON limit, HTTPS redirect/enforcement behind Render proxy, HTTP server timeouts, generic error handler (no stack traces), and graceful `SIGTERM`/`SIGINT` shutdown.

## 6. Frontend Hardening
- **[frontend/src/utils/api.ts](frontend/src/utils/api.ts):** Stored access/refresh tokens strictly in JS module memory (no `localStorage`), enabled `credentials: 'include'`, added automatic token refresh/rotation on `401`, removed `socketId` from `/api/execute`, and added `deleteRoom` / `logout`.
- **[frontend/src/hooks/useSocket.ts](frontend/src/hooks/useSocket.ts):** Authenticated Socket.IO via `withCredentials: true` and `auth: { token }` callback (never URL query), with automatic token refresh on `connect_error` and removal of production debug logs.
- **[frontend/src/components/CodeEditor.tsx](frontend/src/components/CodeEditor.tsx):** Escaped `userName` Markdown in Monaco `hoverMessage` (`isTrusted: false, supportHtml: false`) and enforced `ALLOWED_THEMES`.
- **[frontend/src/utils/fileSystem.ts](frontend/src/utils/fileSystem.ts):** Added `isSafePathSegment`, `isSafeClientPath`, and `sanitizeDownloadName` to guard against prototype pollution and unsafe download/ZIP filenames.
- **[frontend/src/components/RoomManager.tsx](frontend/src/components/RoomManager.tsx), [RoomChat.tsx](frontend/src/components/RoomChat.tsx), [FileExplorer.tsx](frontend/src/components/FileExplorer.tsx), [LandingPage.tsx](frontend/src/components/LandingPage.tsx), [App.tsx](frontend/src/App.tsx):** Added optional passcode UI, `maxLength` bounds, `rel="noopener noreferrer"` on external links, host "Delete Room" button, `room-deleted` handling, non-blocking kick handling, and `files-sync` path filtering.
- **[frontend/index.html](frontend/index.html) & [frontend/public/static.json](frontend/public/static.json):** Added CSP meta tag compatible with Monaco Editor & Socket.IO and static security headers.

## 7. Dependencies
- **[backend/package.json](backend/package.json):** Removed `tmp`; added `helmet`, `express-rate-limit`, `zod`, `bcryptjs`, `cookie-parser`, `dotenv`, `hpp`; updated `express`, `socket.io`, `cors`, `uuid`. (`npm audit` = 0 vulnerabilities).
- **[frontend/package.json](frontend/package.json):** Removed unused `express`, `cors`, `socket.io`, `react-syntax-highlighter`, `uuid`, `@types/uuid`, `nodemon`; updated `socket.io-client`, `react-router-dom`, `vite`, etc. (`npm audit --omit=dev` = 0 vulnerabilities).
