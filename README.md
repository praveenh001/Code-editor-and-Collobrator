# CodeSync – Real-Time Collaborative Code Editor

A secure, full-stack real-time collaborative coding platform built using **React + Vite**, **TypeScript**, **Node.js**, **Express**, **Socket.IO**, and the **Monaco Editor**, featuring live multi-user editing, host-approved changes & join requests, room chat, shared file management, and isolated sandboxed code execution.

**Live Site:** [https://codesync-1-0.onrender.com/](https://codesync-1-0.onrender.com/)

---

## 🧩 Features

### 🌐 Real-Time Collaboration & Room Chat
- Multi-user live code editing powered by Socket.IO
- Live remote cursor indicators with safe Markdown-escaped hover labels
- Real-time participant list, host crown indicator, and join/leave notifications
- Built-in **Room Chat** with message length bounds and rate limiting
- Editor theme switching (`VS Dark`, `Light`, `High Contrast`)

### 🛡️ Room Access Control & Approval Workflow
- Cryptographically random 128-bit Room IDs
- Optional **Room Passcode** protection (hashed with `bcryptjs`)
- **Join Request Queue:** New participants wait for host approval before entering
- **Host Approval Mode:** Optional review mode where participant edits and file operations (`create`, `rename`, `delete`) are submitted as diffs/proposals in an interactive **Monaco DiffEditor** review panel before merging
- Host controls to kick participants or permanently delete rooms

### 🗂️ Shared File System
- Create, rename, and delete files and nested folders
- Instant synchronization across all room participants
- Download individual files or export entire folders as `.zip` archives
- Security protections: path traversal & prototype-pollution blocking, workspace storage/file quotas, default exclusion of sensitive files (`.env`, private keys, credentials), and bounded soft-delete recovery

### 💻 Isolated Multi-Language Code Execution
Supports:
- JavaScript (`node`)
- Python (`python3`)
- C (`gcc`)
- C++ (`g++`)
- Java (`javac` / `java`)
- Go (`go`)

Code never executes directly on the main API server host. Execution runs either inside:
1. **Ephemeral Hardened Docker Containers** (`EXECUTION_MODE=docker` using `sandbox/Dockerfile` with `--network=none`, `--read-only`, `--cap-drop=ALL`, non-root user, CPU/RAM/PID/ulimit caps), or
2. **An Isolated Remote Sandbox Microservice** (`EXECUTION_MODE=remote` using `sandbox-service/` authenticated with HMAC-SHA256 signatures).

When no sandbox runtime is configured, execution fails closed (`503`) for security.

### 🔐 Security Architecture
- Server-issued HMAC-SHA256 session tokens, rotating refresh tokens with reuse detection, and `HttpOnly` cookies
- Authenticated REST APIs and Socket.IO handshake middleware
- Zod schema validation on all HTTP and Socket.IO payloads
- HTTP security headers (`helmet`), `hpp`, strict CORS allowlist, and per-IP/per-user rate limiting
- Optional SQLite persistence (`node:sqlite`) with parameterized queries and AES-256-GCM encryption at rest

---

## 📁 Project Structure

```text
Code-editor-and-Collobrator/
├── backend/
│   ├── src/
│   │   ├── app.js                  # Express + Socket.IO server & room/auth handlers
│   │   ├── config/env.js           # Zod-validated environment configuration
│   │   ├── execution/sandboxRunner.js # Docker / HMAC remote sandbox runner
│   │   ├── security/
│   │   │   ├── auth.js             # Session cookies, JWT-style tokens & rotation
│   │   │   ├── filesystem.js       # Path, quota, sensitive-file & staging guards
│   │   │   ├── rateLimiter.js      # HTTP & Socket.IO sliding-window limiters
│   │   │   └── validation.js       # Zod schemas & output/log sanitizers
│   │   └── storage/store.js        # Memory & optional encrypted SQLite storage
│   ├── test/security.test.js       # Automated security test suite
│   ├── Dockerfile
│   ├── package.json
│   └── server.js                   # Backend entry point
│
├── frontend/
│   ├── public/static.json          # Static hosting routes & security headers
│   ├── src/
│   │   ├── components/
│   │   │   ├── ApprovalPanel.tsx   # Host diff review modal
│   │   │   ├── CodeEditor.tsx      # Monaco Editor + remote cursors
│   │   │   ├── FileExplorer.tsx    # Tree explorer + ZIP/file download
│   │   │   ├── LandingPage.tsx     # Marketing/entry landing page
│   │   │   ├── RoomChat.tsx        # Real-time room chat
│   │   │   ├── RoomManager.tsx     # Create/join room & passcode UI
│   │   │   ├── Terminal.tsx        # Execution output & runner controls
│   │   │   └── UserList.tsx        # Participants, host badge & join approvals
│   │   ├── hooks/useSocket.ts      # Authenticated Socket.IO hook
│   │   ├── types/index.ts
│   │   ├── utils/
│   │   │   ├── api.ts              # In-memory token & refresh-aware API client
│   │   │   └── fileSystem.ts       # Client path & download helpers
│   │   ├── App.tsx
│   │   └── main.tsx
│   ├── index.html                  # CSP & metadata
│   ├── package.json
│   └── vite.config.ts
│
├── sandbox/
│   └── Dockerfile                  # Hardened multi-runtime container image
│
├── sandbox-service/
│   ├── server.js                   # Isolated HMAC-authenticated execution service
│   ├── test/sandbox.test.js        # Sandbox security & timeout tests
│   ├── Dockerfile
│   └── package.json
│
├── docs/screenshots/               # Updated application screenshots
│   ├── landing-page.png
│   ├── room-manager.png
│   └── workspace-editor.png
│
├── .env.example                    # Safe environment variable template
├── docker-compose.yml              # Isolated backend + sandbox container stack
├── render.yaml                     # Render production blueprint
├── SECURITY_AUDIT.md               # Security audit inventory
├── SECURITY_FIXES.md               # Implemented hardening controls
├── SECURITY_TESTS.md               # Security test results
└── DEPLOYMENT_SECURITY.md          # Render & infrastructure security guide
```

---

## ⚙️ Local Installation & Setup

### 1️⃣ Clone the Repository
```bash
git clone https://github.com/praveenh001/Code-editor-and-Collobrator.git
cd Code-editor-and-Collobrator
```

### 2️⃣ Install Dependencies
```bash
cd backend && npm install
cd ../sandbox-service && npm install
cd ../frontend && npm install
```

### 3️⃣ Configure Environment Variables
Copy `.env.example` to `backend/.env` and set your secrets (at least 32 characters for `SANDBOX_API_KEY` and `SESSION_SECRET`):

```env
NODE_ENV=development
PORT=3001
CLIENT_URL=http://localhost:5173
EXECUTION_MODE=remote
SANDBOX_SERVICE_URL=http://127.0.0.1:4001
SANDBOX_API_KEY=your-32-plus-char-random-sandbox-key
```

*(Alternatively, if Docker is installed, run `docker compose up --build` or build `codesync-sandbox:latest` from `sandbox/Dockerfile` and set `EXECUTION_MODE=docker`.)*

### 4️⃣ Start the Services
Run in separate terminals:

```bash
# Terminal 1 – Sandbox Service (port 4001)
cd sandbox-service
SANDBOX_API_KEY=your-32-plus-char-random-sandbox-key npm start

# Terminal 2 – Backend API & Socket.IO (port 3001)
cd backend
npm run dev

# Terminal 3 – Frontend (port 5173)
cd frontend
npm run dev
```

Open `http://localhost:5173` in your browser.

---

## 🧪 Testing & Verification

```bash
# Backend security integration & unit tests
cd backend && npm test

# Sandbox microservice security tests (HMAC, timeout, truncation, env stripping)
cd sandbox-service && node --test test/sandbox.test.js

# Frontend lint & production build
cd frontend && npm run lint && npm run build
```

---

## 🚀 Deployment (Render)

CodeSync includes a multi-service [render.yaml](render.yaml) blueprint (`codesync-frontend`, `codesync-backend`, and `codesync-sandbox`). See [DEPLOYMENT_SECURITY.md](DEPLOYMENT_SECURITY.md) for required Render environment variables (`SESSION_SECRET`, `EXECUTION_MODE=remote`, `SANDBOX_SERVICE_URL`, `SANDBOX_API_KEY`) and infrastructure hardening steps.

---

## 🛠️ Technologies Used

### Frontend
- React 18, TypeScript, Vite
- Monaco Editor (`@monaco-editor/react`)
- Socket.IO Client, React Router
- TailwindCSS, Lucide Icons, JSZip

### Backend & Sandbox
- Node.js, Express, Socket.IO
- Zod, Helmet, HPP, `express-rate-limit`, `bcryptjs`, `cookie-parser`
- Node built-in `node:sqlite` (optional encrypted persistence) & Docker / isolated sandbox service

---

## 📸 Screenshots

### Landing Page
![CodeSync Landing Page](docs/screenshots/landing-page.png)

### Room Creation & Passcode Protection
![CodeSync Room Manager](docs/screenshots/room-manager.png)

### Collaborative Workspace, Isolated Terminal & Room Chat
![CodeSync Workspace Editor](docs/screenshots/workspace-editor.png)

---

## 🔒 Security Documentation
- [SECURITY_AUDIT.md](SECURITY_AUDIT.md)
- [SECURITY_FIXES.md](SECURITY_FIXES.md)
- [SECURITY_TESTS.md](SECURITY_TESTS.md)
- [DEPLOYMENT_SECURITY.md](DEPLOYMENT_SECURITY.md)

---

## 🤝 Contributing
Pull requests are welcome!

## ⭐ Support
If this project helped you, please ⭐ the repo!
