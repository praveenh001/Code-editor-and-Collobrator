# CodeSync Production Deployment & Security Guide (Render)

## 1. Architecture Overview for Production

CodeSync consists of three services defined in [render.yaml](render.yaml):

1. **`codesync-frontend`** (Static Site): React + Vite production bundle with security headers (`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `HSTS`, `Referrer-Policy`, `Permissions-Policy`) and CSP in [frontend/index.html](frontend/index.html).
2. **`codesync-backend`** (Node.js Web Service): Express + Socket.IO API server. **Never executes untrusted user code locally.** Communicates with `codesync-sandbox` over Render's private network using HMAC-SHA256 signed requests.
3. **`codesync-sandbox`** (Private Docker Service): Runs [sandbox-service/Dockerfile](sandbox-service/Dockerfile) as non-root user `sandbox` (`UID 10001`), isolated from the main API server and public internet.

---

## 2. Required Manual Render Configuration

Application code cannot enforce platform-level infrastructure settings on its own. Configure the following in the Render Dashboard:

### A. Backend Service (`codesync-backend`)
- **Environment Variables:**
  - `NODE_ENV=production`
  - `CLIENT_URL=https://codesync-1-0.onrender.com` (set to your exact frontend HTTPS origin)
  - `SESSION_SECRET`: Cryptographically random $\ge 64$-character hex string (`generateValue: true` in `render.yaml`)
  - `DATA_ENCRYPTION_KEY`: 64-character hex string (32 bytes) for encrypting SQLite room/session payloads at rest
  - `EXECUTION_MODE=remote` (or `docker` ONLY if deployed on a dedicated VM/host with a rootless/hardened Docker daemon)
  - `SANDBOX_SERVICE_URL`: Internal private URL of `codesync-sandbox` (e.g. `http://codesync-sandbox:4001`)
  - `SANDBOX_API_KEY`: Shared $\ge 32$-character secret matching `codesync-sandbox`
  - `STORAGE_MODE=sqlite`
  - `DB_PATH=/var/data/codesync.sqlite` (attach a **Render Persistent Disk** mounted at `/var/data` with `0700` permissions and automated Render disk snapshots enabled)
  - `TRUST_PROXY=1`
  - `ALLOW_INSECURE_HTTP=false`
- **Health Check Path:** `/api/health`

### B. Sandbox Service (`codesync-sandbox`)
- **Service Type:** **Private Service** (`type: pserv` on paid Render plans, so it is unreachable from the public internet), OR on **Render Free Tier**, deploy as a **Web Service** with **Runtime: Docker**, **Root Directory:** `sandbox-service`, **Dockerfile Path:** `./Dockerfile`, **Health Check Path:** `/health`, and **Environment Variables:** `NODE_ENV=production` and a random `SANDBOX_API_KEY` ($\ge 32$ chars). Because `sandbox-service` verifies HMAC-SHA256 signatures on every `/execute` request, unauthenticated public requests are rejected with `401`/`403`.
- Then on **`codesync-bgac`** (your backend service on Render), add these Environment Variables in Render Dashboard:
  - `EXECUTION_MODE=remote`
  - `SANDBOX_SERVICE_URL=https://<your-sandbox-service>.onrender.com` (or internal `hostport` if using Private Service)
  - `SANDBOX_API_KEY=<exact same key as codesync-sandbox>`
  - `SESSION_SECRET=<random 64-char hex string>`
- **Runtime:** Docker ([sandbox-service/Dockerfile](sandbox-service/Dockerfile)).
- **Egress Firewall / Network Isolation:** On Render or self-hosted Docker/Kubernetes, block outbound internet egress from the sandbox service/containers (`--network=none` in Docker mode, or VPC egress deny rules on the sandbox service) so untrusted user code cannot make outbound network requests or scan internal metadata endpoints (`169.254.169.254`).
- **Resource Limits:** Enforce container CPU/memory/PID limits at the orchestrator level (see [docker-compose.yml](docker-compose.yml) for reference flags).

### C. Frontend Static Site (`codesync-frontend`)
- **Build Command:** `npm ci && npm run build`
- **Publish Directory:** `dist`
- **Public Env Vars (non-secret only):**
  - `VITE_API_URL=https://<your-backend-domain>/api`
  - `VITE_SOCKET_URL=https://<your-backend-domain>`
- **Important Note on Cross-Site Cookies:** Because `codesync-1-0.onrender.com` and `codesync-bgac.onrender.com` are different `onrender.com` subdomains (cross-site), attach a custom domain with subdomains (`app.yourdomain.com` and `api.yourdomain.com`) if you want first-party `HttpOnly` cookie compatibility across browsers with strict third-party cookie blocking (Safari/Brave). In-memory Bearer token auth + refresh token rotation is already built in as a fallback.

---

## 3. Git Repository Hygiene & Secret Rotation
- Previously, `backend/node_modules` was tracked in Git commit `2b0b146`. Run `git rm -r --cached backend/node_modules` and commit with the new root [.gitignore](.gitignore) so `node_modules` and `.env` files are never committed.
- If any secrets or keys were ever stored locally outside Git, rotate them before deploying:
  - Generate `SESSION_SECRET`: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`
  - Generate `DATA_ENCRYPTION_KEY`: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
  - Generate `SANDBOX_API_KEY`: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`

---

## 4. Remaining Risks & Infrastructure-Dependent Protections

1. **Docker Daemon Not Available in Local Windows Environment / Render Standard Web Service:**
   - Render's standard Node web service does not provide a Docker daemon. Therefore `EXECUTION_MODE=remote` with `codesync-sandbox` (deployed as a Private Docker Service) is required on Render, or `EXECUTION_MODE=docker` on a VM/host running [sandbox/Dockerfile](sandbox/Dockerfile).
2. **Container Egress & Kernel Isolation on Managed PaaS:**
   - Inside `sandbox-service`, `spawn()` strips environment variables, enforces timeouts, and limits output size, **but OS-level cgroup PID limits, memory limits, and outbound network blocking (`--network=none`) rely on the container runtime/orchestrator** (Docker Compose `internal: true` / Docker `--network=none` / Kubernetes NetworkPolicy / gVisor or Firecracker microVMs). For multi-tenant public internet exposure, running the sandbox inside gVisor (`runsc`) or Firecracker microVMs is strongly recommended.
3. **Frontend Dev-Only Dependency Advisories:**
   - Production dependencies in `backend`, `frontend`, and `sandbox-service` have **0 vulnerabilities**. Remaining `npm audit` findings in `frontend` are exclusively in build/lint devDependencies (`vite 5` / `esbuild` / `eslint` / `typescript-eslint`), which require a major upgrade to Vite 8 / ESLint 10 if you want `npm audit` (dev) to also report zero.
4. **DDoS / Volumetric Flood Protection:**
   - Application-level rate limiting (`express-rate-limit` and Socket.IO sliding-window limiters) protects against per-IP and per-session abuse, while volumetric L3/L4/L7 DDoS mitigation should be placed behind Cloudflare or Render's edge WAF.
5. **Monaco CDN Dependency in CSP:**
   - `@monaco-editor/react` loads Monaco scripts/styles from `https://cdn.jsdelivr.net` by default; for air-gapped or zero-third-party-CDN CSP, bundle `monaco-editor` locally via `loader.config({ monaco })` and remove `https://cdn.jsdelivr.net` from CSP.
