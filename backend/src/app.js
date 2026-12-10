const express = require("express");
const http = require("http");
const socketIo = require("socket.io");
const cors = require("cors");
const helmet = require("helmet");
const hpp = require("hpp");
const cookieParser = require("cookie-parser");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const { v4: uuidv4 } = require("uuid");

const { config: defaultConfig } = require("./config/env");
const { createAuthManager, hashSecret, generateOpaqueToken, timingSafeEqualStr } = require("./security/auth");
const { createHttpLimiters, SlidingWindowRateLimiter } = require("./security/rateLimiter");
const {
  isValidPath,
  isSensitivePath,
  isPathAllowedByRoom,
  createNullProtoMap,
  checkWorkspaceQuota,
  countMissingParentFolders,
  ensureParentFolders,
  serializeFilesForClient,
  MAX_TRASH_ITEMS,
  TRASH_TTL_MS,
} = require("./security/filesystem");
const {
  escapeForLog,
  sanitizeTerminalOutput,
  roomIdSchema,
  sessionInitSchema,
  createRoomSchema,
  executeCodeSchema,
  joinRoomSchema,
  roomOnlySchema,
  reviewJoinSchema,
  kickUserSchema,
  codeChangeSchema,
  cursorChangeSchema,
  setApprovalModeSchema,
  submitProposalSchema,
  reviewProposalSchema,
  chatMessageSchema,
  createFileSchema,
  createFolderSchema,
  deleteItemSchema,
  renameItemSchema,
  restoreItemSchema,
  sensitiveAllowlistSchema,
} = require("./security/validation");
const { SandboxRunner } = require("./execution/sandboxRunner");
const { createStorage } = require("./storage/store");

const MAX_ROOMS = 500;
const MAX_PARTICIPANTS_PER_ROOM = 25;
const MAX_PENDING_JOINS_PER_ROOM = 20;
const MAX_PROPOSALS_PER_ROOM = 50;
const MAX_CONNECTIONS_PER_IP = 15;
const MAX_CONNECTIONS_PER_USER = 5;
const ROOM_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const EMPTY_ROOM_CLEANUP_MS = 5 * 60 * 1000;
const HOST_GRACE_MS = 15 * 1000;

function createCodeSyncApp(customConfig = {}) {
  const cfg = { ...defaultConfig, ...customConfig };
  const app = express();
  const server = http.createServer(app);

  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = cfg.isTest ? 100 : 65_000;

  app.disable("x-powered-by");
  app.set("trust proxy", cfg.trustProxy);

  const storage = createStorage({
    storageMode: cfg.storageMode,
    dbPath: cfg.dbPath,
    encryptionKey: cfg.encryptionKey,
  });
  const auth = createAuthManager(storage);
  const limiters = createHttpLimiters({ isTest: cfg.isTest });
  const socketRateLimiter = new SlidingWindowRateLimiter();
  const sandboxRunner =
    customConfig.sandboxRunner ||
    new SandboxRunner({
      executionMode: cfg.executionMode,
      sandboxImage: cfg.sandboxImage,
      sandboxServiceUrl: cfg.sandboxServiceUrl,
      sandboxApiKey: cfg.sandboxApiKey,
    });

  const { rooms, roomFileSystem } = storage;
  const roomCleanupTimers = new Map();
  const hostGraceTimers = new Map();
  const ipConnectionCounts = new Map();
  const userConnectionCounts = new Map();

  // Enforce HTTPS in production behind reverse proxy (Render)
  app.use((req, res, next) => {
    if (cfg.isProd && !cfg.allowInsecureHttp) {
      const proto = req.headers["x-forwarded-proto"];
      if (proto && proto !== "https") {
        if (req.method === "GET" || req.method === "HEAD") {
          return res.redirect(301, `https://${req.headers.host}${req.originalUrl}`);
        }
        return res.status(403).json({ error: "HTTPS is required." });
      }
    }
    return next();
  });

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'none'"],
          formAction: ["'none'"],
        },
      },
      crossOriginResourcePolicy: { policy: "cross-origin" },
      hsts: cfg.isProd
        ? { maxAge: 31536000, includeSubDomains: true, preload: true }
        : false,
      frameguard: { action: "deny" },
      referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    })
  );

  const isOriginAllowed = (origin) => {
    if (!origin) return true;
    return cfg.allowedOrigins.includes(origin);
  };

  app.use(
    cors({
      origin(origin, callback) {
        if (isOriginAllowed(origin)) {
          return callback(null, true);
        }
        const err = new Error("Origin not allowed by CORS");
        err.status = 403;
        return callback(err);
      },
      methods: ["GET", "POST", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
      credentials: true,
      maxAge: 600,
    })
  );

  app.use(cookieParser());
  app.use(hpp());
  app.use(express.json({ limit: "128kb" }));

  // Handle malformed JSON & oversized bodies cleanly without leaking internals
  app.use((err, req, res, next) => {
    if (err && err.type === "entity.too.large") {
      return res.status(413).json({ error: "Request body exceeds maximum allowed size." });
    }
    if (err && err.type === "entity.parse.failed") {
      return res.status(400).json({ error: "Invalid JSON request body." });
    }
    if (err && err.status === 403) {
      return res.status(403).json({ error: "Cross-origin request blocked." });
    }
    return next(err);
  });

  app.use("/api", limiters.globalApiLimiter);

  const io = socketIo(server, {
    maxHttpBufferSize: 1e6,
    pingTimeout: 20_000,
    pingInterval: 25_000,
    cors: {
      origin(origin, callback) {
        if (isOriginAllowed(origin)) {
          return callback(null, true);
        }
        return callback(new Error("Origin not allowed"));
      },
      methods: ["GET", "POST"],
      credentials: true,
    },
    allowRequest(req, callback) {
      const origin = req.headers.origin;
      if (!isOriginAllowed(origin)) {
        return callback("Origin not allowed", false);
      }
      const ip = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket.remoteAddress || "unknown";
      const currentIpCount = ipConnectionCounts.get(ip) || 0;
      if (currentIpCount >= MAX_CONNECTIONS_PER_IP) {
        return callback("Too many active connections from this IP", false);
      }
      return callback(null, true);
    },
  });

  // --- Helper functions ---
  function clearHostGraceTimer(roomId) {
    if (hostGraceTimers.has(roomId)) {
      clearTimeout(hostGraceTimers.get(roomId));
      hostGraceTimers.delete(roomId);
    }
  }

  function clearRoomCleanupTimer(roomId) {
    if (roomCleanupTimers.has(roomId)) {
      clearTimeout(roomCleanupTimers.get(roomId));
      roomCleanupTimers.delete(roomId);
    }
  }

  function purgeExpiredRoomTokens(room) {
    const now = Date.now();
    for (const [hash, entry] of room.approvedMemberHashes.entries()) {
      if (!entry || now > entry.expiresAt) {
        room.approvedMemberHashes.delete(hash);
      }
    }
  }

  function purgeExpiredTrash(room) {
    if (!room.trash) room.trash = [];
    const now = Date.now();
    room.trash = room.trash.filter((t) => now - t.deletedAt <= TRASH_TTL_MS);
  }

  function sendPendingJoinsToHost(room) {
    if (room.hostId) {
      io.to(room.hostId).emit("pending-joins-sync", Array.from(room.pendingJoins.values()));
    }
  }

  function proposalList(room) {
    return Array.from(room.proposals.values());
  }

  function sendProposalsToHost(room) {
    if (room.hostId) {
      io.to(room.hostId).emit("proposals-sync", proposalList(room));
    }
  }

  function rejectAllPendingJoins(room, reason) {
    for (const [pendingId] of room.pendingJoins) {
      const targetSocket = io.sockets.sockets.get(pendingId);
      if (targetSocket) {
        targetSocket.pendingRoomId = null;
        targetSocket.emit("join-rejected", { roomId: room.id, message: reason });
      }
    }
    room.pendingJoins.clear();
  }

  function destroyRoom(roomId, reason = "Room deleted by host.") {
    const room = rooms.get(roomId);
    if (!room) return;

    clearHostGraceTimer(roomId);
    clearRoomCleanupTimer(roomId);
    rejectAllPendingJoins(room, reason);

    io.to(roomId).emit("room-deleted", { roomId, message: reason });

    for (const u of room.users) {
      const s = io.sockets.sockets.get(u.id);
      if (s) {
        s.leave(roomId);
        s.roomId = null;
        s.memberTokenHash = null;
      }
    }

    rooms.delete(roomId);
    roomFileSystem.delete(roomId);
    storage.removePersistedRoom?.(roomId);
  }

  function startRoomCleanup(roomId) {
    if (roomCleanupTimers.has(roomId)) return;
    const timer = setTimeout(() => {
      const room = rooms.get(roomId);
      if (room && room.users.length === 0) {
        destroyRoom(roomId, "Room expired due to inactivity.");
      }
    }, EMPTY_ROOM_CLEANUP_MS);
    roomCleanupTimers.set(roomId, timer);
  }

  function transferHost(roomId) {
    const room = rooms.get(roomId);
    if (!room) return;
    if (room.users.length > 0) {
      const nextHost = room.users[0];
      room.hostId = nextHost.id;
      room.hostUserId = nextHost.userId;
      room.hostName = nextHost.name;
      const newHostToken = generateOpaqueToken(32);
      room.hostTokenHash = hashSecret(newHostToken);
      io.to(nextHost.id).emit("host-token", { roomId, hostToken: newHostToken });
      sendProposalsToHost(room);
      sendPendingJoinsToHost(room);
    } else {
      room.hostId = null;
      room.hostTokenHash = null;
      rejectAllPendingJoins(room, "The host left the room.");
    }
    io.to(roomId).emit("users-list", {
      users: room.users.map(({ id, name, joinedAt }) => ({ id, name, joinedAt })),
      hostId: room.hostId,
    });
    storage.persistRoom?.(roomId);
  }

  function isRoomMember(socket, roomId) {
    const room = rooms.get(roomId);
    if (!room || socket.roomId !== roomId) return false;
    return room.users.some(
      (u) => u.id === socket.id && u.userId === socket.data.auth?.userId
    );
  }

  function isRoomHost(socket, roomId) {
    const room = rooms.get(roomId);
    if (!room || socket.roomId !== roomId) return false;
    return (
      socket.id === room.hostId &&
      socket.data.auth?.userId === room.hostUserId
    );
  }

  function canEditDirectly(socket, roomId) {
    if (!isRoomMember(socket, roomId)) return false;
    const room = rooms.get(roomId);
    return !room.requireApproval || isRoomHost(socket, roomId);
  }

  function denyEdit(socket) {
    socket.emit("error", {
      message: "Host approval is required. Submit your changes for review instead.",
    });
  }

  function applyCreateFile(roomId, fileName, content = "") {
    const room = rooms.get(roomId);
    if (!room) return { ok: false, reason: "Room not found." };
    if (!isValidPath(fileName)) return { ok: false, reason: "Invalid file path." };
    if (!isPathAllowedByRoom(room, fileName)) {
      return {
        ok: false,
        reason: `"${fileName}" matches a sensitive file pattern (.env, keys, credentials) and is blocked from room sync by default.`,
      };
    }

    if (!roomFileSystem.has(roomId)) roomFileSystem.set(roomId, createNullProtoMap());
    const files = roomFileSystem.get(roomId);
    if (Object.hasOwn(files, fileName)) {
      return { ok: false, reason: `"${fileName}" already exists.` };
    }

    const cleanContent = typeof content === "string" ? content : "";
    const missingParents = countMissingParentFolders(files, fileName);
    const quota = checkWorkspaceQuota(
      files,
      1 + missingParents,
      Buffer.byteLength(cleanContent, "utf8")
    );
    if (!quota.ok) return quota;

    ensureParentFolders(files, fileName);
    const baseName = fileName.split("/").pop();
    files[fileName] = {
      name: baseName,
      content: cleanContent,
      type: "file",
      createdAt: new Date(),
    };
    io.to(roomId).emit("file-created", { fileName, file: files[fileName] });
    storage.persistRoom?.(roomId);
    return { ok: true };
  }

  function applyCreateFolder(roomId, folderName) {
    const room = rooms.get(roomId);
    if (!room) return { ok: false, reason: "Room not found." };
    if (!isValidPath(folderName)) return { ok: false, reason: "Invalid folder path." };
    if (!isPathAllowedByRoom(room, folderName)) {
      return {
        ok: false,
        reason: `"${folderName}" matches a sensitive folder pattern and is blocked by default.`,
      };
    }

    if (!roomFileSystem.has(roomId)) roomFileSystem.set(roomId, createNullProtoMap());
    const files = roomFileSystem.get(roomId);
    if (Object.hasOwn(files, folderName)) {
      return { ok: false, reason: `"${folderName}" already exists.` };
    }

    const missingParents = countMissingParentFolders(files, folderName);
    const quota = checkWorkspaceQuota(files, 1 + missingParents, 0);
    if (!quota.ok) return quota;

    ensureParentFolders(files, folderName);
    const baseName = folderName.split("/").pop();
    files[folderName] = {
      name: baseName,
      type: "folder",
      children: Object.create(null),
      expanded: true,
      createdAt: new Date(),
    };
    io.to(roomId).emit("folder-created", {
      folderName,
      folder: { ...files[folderName], children: {} },
    });
    storage.persistRoom?.(roomId);
    return { ok: true };
  }

  function applyDeleteItem(roomId, itemPath) {
    if (!isValidPath(itemPath) || !roomFileSystem.has(roomId)) {
      return { ok: false, reason: "Invalid path." };
    }
    const files = roomFileSystem.get(roomId);
    if (!Object.hasOwn(files, itemPath)) {
      return { ok: false, reason: `"${itemPath}" no longer exists.` };
    }
    const room = rooms.get(roomId);

    // Safe deletion: snapshot deleted subtree in bounded room trash for host recovery
    const snapshot = [];
    Object.keys(files).forEach((key) => {
      if (key === itemPath || key.startsWith(itemPath + "/")) {
        snapshot.push({ path: key, item: files[key] });
        delete files[key];
      }
    });

    if (room) {
      purgeExpiredTrash(room);
      room.trash.unshift({
        id: uuidv4(),
        rootPath: itemPath,
        entries: snapshot,
        deletedAt: Date.now(),
      });
      if (room.trash.length > MAX_TRASH_ITEMS) {
        room.trash.length = MAX_TRASH_ITEMS;
      }

      let proposalsChanged = false;
      for (const [id, p] of room.proposals) {
        if (
          p.kind === "edit" &&
          (p.fileName === itemPath || p.fileName.startsWith(itemPath + "/"))
        ) {
          room.proposals.delete(id);
          proposalsChanged = true;
          io.to(p.fromId).emit("proposal-result", {
            proposalId: id,
            kind: p.kind,
            fileName: p.fileName,
            content: p.content,
            approved: false,
            reason: "File was deleted",
          });
        }
      }
      if (proposalsChanged) sendProposalsToHost(room);
    }

    io.to(roomId).emit("item-deleted", { path: itemPath });
    storage.persistRoom?.(roomId);
    return { ok: true };
  }

  function applyRenameItem(roomId, oldPath, newPath) {
    const room = rooms.get(roomId);
    if (!room) return { ok: false, reason: "Room not found." };
    if (!isValidPath(oldPath) || !isValidPath(newPath) || oldPath === newPath) {
      return { ok: false, reason: "Invalid rename path." };
    }
    if (!isPathAllowedByRoom(room, newPath)) {
      return {
        ok: false,
        reason: `"${newPath}" matches a sensitive file pattern and is blocked by default.`,
      };
    }
    if (!roomFileSystem.has(roomId)) {
      return { ok: false, reason: "Workspace not found." };
    }
    const files = roomFileSystem.get(roomId);
    const target = Object.hasOwn(files, oldPath) ? files[oldPath] : null;
    if (!target) {
      return { ok: false, reason: `"${oldPath}" no longer exists.` };
    }
    if (Object.hasOwn(files, newPath)) {
      return { ok: false, reason: `"${newPath}" already exists.` };
    }
    if (target.type === "folder" && newPath.startsWith(oldPath + "/")) {
      return { ok: false, reason: "Cannot move a folder into itself." };
    }

    const missingParents = countMissingParentFolders(files, newPath);
    const quota = checkWorkspaceQuota(files, missingParents, 0);
    if (!quota.ok) return quota;

    ensureParentFolders(files, newPath);
    const newName = newPath.split("/").pop();
    if (target.type === "folder") {
      const prefix = oldPath + "/";
      const childKeys = Object.keys(files).filter((k) => k.startsWith(prefix));
      files[newPath] = { ...target, name: newName };
      delete files[oldPath];
      for (const oldKey of childKeys) {
        const newKey = newPath + oldKey.slice(oldPath.length);
        files[newKey] = files[oldKey];
        delete files[oldKey];
      }
    } else {
      files[newPath] = { ...target, name: newName };
      delete files[oldPath];
    }

    let proposalsChanged = false;
    for (const p of room.proposals.values()) {
      if (p.kind !== "edit") continue;
      if (p.fileName === oldPath) {
        p.fileName = newPath;
        proposalsChanged = true;
      } else if (target.type === "folder" && p.fileName.startsWith(oldPath + "/")) {
        p.fileName = newPath + p.fileName.slice(oldPath.length);
        proposalsChanged = true;
      }
    }
    if (proposalsChanged) sendProposalsToHost(room);

    io.to(roomId).emit("item-renamed", { oldPath, newPath });
    storage.persistRoom?.(roomId);
    return { ok: true };
  }

  function queueFileOpProposal(socket, roomId, fields) {
    const room = rooms.get(roomId);
    if (!room || !isRoomMember(socket, roomId)) return;
    if (room.proposals.size >= MAX_PROPOSALS_PER_ROOM) {
      return socket.emit("error", { message: "Proposal queue is full. Wait for host review." });
    }

    for (const [id, p] of room.proposals) {
      if (
        p.kind === "file-op" &&
        p.fromId === socket.id &&
        p.operation === fields.operation &&
        p.fileName === fields.fileName &&
        p.oldPath === fields.oldPath &&
        p.newPath === fields.newPath
      ) {
        room.proposals.delete(id);
      }
    }

    const proposal = {
      id: uuidv4(),
      kind: "file-op",
      fromId: socket.id,
      fromName: socket.userName,
      createdAt: new Date(),
      ...fields,
    };
    room.proposals.set(proposal.id, proposal);

    socket.emit("proposal-submitted", {
      proposalId: proposal.id,
      kind: proposal.kind,
      operation: proposal.operation,
      fileName: proposal.fileName,
      oldPath: proposal.oldPath,
      newPath: proposal.newPath,
    });
    sendProposalsToHost(room);
  }

  function admitUserToRoom(socket, room, cleanName, plainMemberToken, plainHostToken) {
    const roomId = room.id;

    socket.pendingRoomId = null;
    socket.join(roomId);
    socket.roomId = roomId;
    socket.userName = cleanName;

    if (room.hostId === socket.id && plainHostToken) {
      socket.emit("host-token", { roomId, hostToken: plainHostToken });
    } else if (plainMemberToken) {
      socket.memberTokenHash = hashSecret(plainMemberToken);
      socket.emit("member-token", { roomId, memberToken: plainMemberToken });
    }

    clearRoomCleanupTimer(roomId);

    const userId = socket.data.auth.userId;
    const existingIdx = room.users.findIndex((u) => u.id === socket.id);
    if (existingIdx === -1) {
      room.users.push({
        id: socket.id,
        userId,
        name: cleanName,
        joinedAt: new Date(),
      });
    } else {
      room.users[existingIdx].name = cleanName;
    }

    const publicUsers = room.users.map(({ id, name, joinedAt }) => ({ id, name, joinedAt }));

    socket.emit("join-approved", {
      roomId,
      userName: cleanName,
      memberToken: plainMemberToken,
    });

    socket.emit("files-sync", serializeFilesForClient(roomFileSystem.get(roomId) || {}));
    socket.emit("users-list", {
      users: publicUsers,
      hostId: room.hostId,
    });
    socket.emit("approval-mode", { enabled: room.requireApproval });
    if (room.hostId === socket.id) {
      socket.emit("proposals-sync", proposalList(room));
      sendPendingJoinsToHost(room);
    }

    socket.to(roomId).emit("user-joined", {
      user: { id: socket.id, name: cleanName },
      users: publicUsers,
      hostId: room.hostId,
    });
  }

  // --- REST Routes ---
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
  });

  app.post("/api/auth/session", limiters.authLimiter, (req, res) => {
    const parsed = sessionInitSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid session request." });
    }

    // Check if caller presented an existing session to invalidate (session fixation defense)
    const existingTokens = auth.extractHttpTokens(req);
    const existingAuth = auth.validateSessionFromTokens(existingTokens);

    const issued = auth.issueSession({
      userName: parsed.data.userName || "",
      existingSessionId: existingAuth?.sessionId || null,
    });

    auth.setSessionCookie(res, issued.cookieToken);
    return res.status(201).json({
      userId: issued.userId,
      accessToken: issued.accessToken,
      refreshToken: issued.refreshToken,
      expiresInMs: issued.expiresInMs,
    });
  });

  app.post("/api/auth/refresh", limiters.authLimiter, (req, res) => {
    const refreshToken = typeof req.body?.refreshToken === "string" ? req.body.refreshToken : null;
    const tokens = auth.extractHttpTokens(req);
    const existing = tokens.cookieToken ? auth.validateSessionFromTokens({ cookieToken: tokens.cookieToken }) : null;

    const rotated = auth.rotateSession(refreshToken, existing?.sessionId || null);
    if (!rotated) {
      auth.clearSessionCookie(res);
      return res.status(401).json({ error: "Session expired or invalid. Please start a new session." });
    }

    auth.setSessionCookie(res, rotated.cookieToken);
    return res.json({
      userId: rotated.userId,
      accessToken: rotated.accessToken,
      refreshToken: rotated.refreshToken,
      expiresInMs: rotated.expiresInMs,
    });
  });

  app.post("/api/auth/logout", auth.authenticateHttp, (req, res) => {
    const { userId, sessionId } = req.auth;
    auth.revokeSession(sessionId);
    auth.clearSessionCookie(res);

    // Disconnect/remove sockets bound to this session
    for (const s of io.sockets.sockets.values()) {
      if (s.data.auth?.sessionId === sessionId) {
        s.disconnect(true);
      }
    }

    // Revoke member tokens bound to this user across rooms
    for (const room of rooms.values()) {
      for (const [hash, entry] of room.approvedMemberHashes.entries()) {
        if (entry.userId === userId) {
          room.approvedMemberHashes.delete(hash);
        }
      }
    }

    return res.json({ message: "Logged out successfully." });
  });

  app.get("/api/auth/me", auth.authenticateHttp, (req, res) => {
    return res.json({ userId: req.auth.userId, userName: req.auth.userName || null });
  });

  app.post(
    "/api/rooms/create",
    auth.authenticateHttp,
    limiters.createRoomLimiter,
    async (req, res) => {
      if (rooms.size >= MAX_ROOMS) {
        return res.status(503).json({ error: "Server room capacity reached. Try again later." });
      }

      const parsed = createRoomSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid room parameters." });
      }

      const roomId = crypto.randomBytes(16).toString("base64url");
      const rawPasscode = parsed.data.passcode ? parsed.data.passcode.trim() : "";
      const passcodeHash = rawPasscode ? await bcrypt.hash(rawPasscode, 12) : null;
      const initialHostToken = generateOpaqueToken(32);

      rooms.set(roomId, {
        id: roomId,
        users: [],
        createdAt: new Date(),
        creatorUserId: req.auth.userId,
        hostId: null,
        hostUserId: req.auth.userId,
        hostName: null,
        hostTokenHash: hashSecret(initialHostToken),
        passcodeHash,
        approvedMemberHashes: new Map(),
        allowedSensitivePaths: new Set(),
        pendingJoins: new Map(),
        requireApproval: false,
        proposals: new Map(),
        trash: [],
      });

      roomFileSystem.set(
        roomId,
        createNullProtoMap({
          "main.js": {
            name: "main.js",
            content:
              '// Welcome to CodeSync!\nconsole.log("Hello, world from CodeSync!");',
            type: "file",
          },
        })
      );

      startRoomCleanup(roomId);
      storage.persistRoom?.(roomId);

      console.log(`Room ${escapeForLog(roomId)} created by user ${escapeForLog(req.auth.userId)}`);
      return res.status(201).json({
        roomId,
        hasPasscode: Boolean(passcodeHash),
        hostToken: initialHostToken,
        message: "Room created successfully",
      });
    }
  );

  app.get("/api/rooms/:roomId", auth.authenticateHttp, limiters.checkRoomLimiter, (req, res) => {
    const parsed = roomIdSchema.safeParse(req.params.roomId);
    if (!parsed.success) {
      return res.status(404).json({ exists: false, message: "Room not found" });
    }
    const room = rooms.get(parsed.data);
    if (!room) {
      return res.status(404).json({ exists: false, message: "Room not found" });
    }
    return res.json({
      exists: true,
      requiresPasscode: Boolean(room.passcodeHash),
    });
  });

  app.delete("/api/rooms/:roomId", auth.authenticateHttp, (req, res) => {
    const parsed = roomIdSchema.safeParse(req.params.roomId);
    if (!parsed.success) {
      return res.status(404).json({ error: "Room not found" });
    }
    const room = rooms.get(parsed.data);
    if (!room) {
      return res.status(404).json({ error: "Room not found" });
    }
    if (room.hostUserId !== req.auth.userId) {
      return res.status(403).json({ error: "Only the room host can delete this room." });
    }
    destroyRoom(parsed.data, "Room was deleted by the host.");
    return res.json({ message: "Room deleted successfully." });
  });

  app.post(
    "/api/execute",
    auth.authenticateHttp,
    limiters.executeLimiter,
    async (req, res) => {
      const parsed = executeCodeSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({
          output: parsed.error.issues[0]?.message || "Invalid execution request.",
          exitCode: 1,
          error: true,
        });
      }

      const { roomId, language, code } = parsed.data;
      const room = rooms.get(roomId);
      if (!room) {
        return res.status(404).json({ error: "Room not found" });
      }

      // Verify actual room membership from authenticated userId (never trust client socketId!)
      const member = room.users.find((u) => u.userId === req.auth.userId);
      if (!member) {
        return res.status(403).json({
          output: "Forbidden: you must be an active participant of this room to execute code.",
          exitCode: 1,
          error: true,
        });
      }

      // When approval mode is enabled, non-hosts can only execute code matching an approved room file
      if (room.requireApproval && room.hostUserId !== req.auth.userId) {
        const files = roomFileSystem.get(roomId) || {};
        const matchesApprovedFile = Object.values(files).some(
          (f) => f && f.type === "file" && f.content === code
        );
        if (!matchesApprovedFile) {
          return res.status(403).json({
            output:
              "Approval mode is enabled: unapproved code cannot be executed. Submit your changes for host approval first.",
            exitCode: 1,
            error: true,
          });
        }
      }

      const result = await sandboxRunner.execute({
        code,
        language,
        userId: req.auth.userId,
      });

      const safeOutput = sanitizeTerminalOutput(result.output || "");
      if (result.status === 200) {
        const executorSocket = io.sockets.sockets.get(member.id);
        if (executorSocket && executorSocket.roomId === roomId) {
          executorSocket.to(roomId).emit("code-executed", {
            output: safeOutput,
            exitCode: result.exitCode,
            executedBy: member.name,
          });
        }
      }

      return res.status(result.status).json({
        output: safeOutput,
        exitCode: result.exitCode,
        error: result.error,
      });
    }
  );

  // --- Socket.IO Authentication & Events ---
  io.use(auth.authenticateSocket);

  io.on("connection", (socket) => {
    const ip =
      socket.handshake.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
      socket.handshake.address ||
      "unknown";
    const userId = socket.data.auth.userId;

    const userConns = userConnectionCounts.get(userId) || 0;
    if (userConns >= MAX_CONNECTIONS_PER_USER) {
      socket.emit("error", { message: "Too many concurrent connections for this session." });
      socket.disconnect(true);
      return;
    }

    ipConnectionCounts.set(ip, (ipConnectionCounts.get(ip) || 0) + 1);
    userConnectionCounts.set(userId, userConns + 1);

    const checkEventRate = (eventName, max, windowMs) => {
      const ok = socketRateLimiter.consume(`${userId}:${socket.id}:${eventName}`, max, windowMs);
      if (!ok) {
        socket.emit("error", { message: "Rate limit exceeded. Please slow down." });
      }
      return ok;
    };

    socket.on("join-room", async (payload) => {
      if (!checkEventRate("join-room", 10, 30_000)) return;
      const parsed = joinRoomSchema.safeParse(payload || {});
      if (!parsed.success) {
        return socket.emit("error", {
          message: parsed.error.issues[0]?.message || "Invalid join request.",
        });
      }

      const { roomId, userName: cleanName, passcode, hostToken, memberToken } = parsed.data;
      const room = rooms.get(roomId);
      if (!room) {
        return socket.emit("error", { message: "Room not found" });
      }

      purgeExpiredRoomTokens(room);

      const isCreator = room.creatorUserId === userId;
      const providedHostHash = hostToken ? hashSecret(hostToken) : null;
      const validHostToken =
        providedHostHash &&
        room.hostTokenHash &&
        timingSafeEqualStr(providedHostHash, room.hostTokenHash) &&
        room.hostUserId === userId;

      // Host initial join or reconnect (verified by userId and/or rotating hostToken)
      if ((!room.hostId && isCreator) || validHostToken) {
        const rotatedHostToken = generateOpaqueToken(32);
        room.hostId = socket.id;
        room.hostUserId = userId;
        room.hostName = cleanName;
        room.hostTokenHash = hashSecret(rotatedHostToken);
        clearHostGraceTimer(roomId);
        return admitUserToRoom(socket, room, cleanName, undefined, rotatedHostToken);
      }

      // Approved participant reconnect (token verified & bound to same authenticated userId, then rotated!)
      if (memberToken) {
        const providedMemberHash = hashSecret(memberToken);
        const tokenRecord = room.approvedMemberHashes.get(providedMemberHash);
        if (tokenRecord && tokenRecord.userId === userId) {
          if (room.users.length >= MAX_PARTICIPANTS_PER_ROOM) {
            return socket.emit("error", { message: "Room is currently full." });
          }
          // Rotate member token on every reconnect to prevent token replay
          room.approvedMemberHashes.delete(providedMemberHash);
          const nextMemberToken = generateOpaqueToken(32);
          room.approvedMemberHashes.set(hashSecret(nextMemberToken), {
            userId,
            expiresAt: Date.now() + ROOM_TOKEN_TTL_MS,
          });
          return admitUserToRoom(socket, room, cleanName, nextMemberToken);
        }
      }

      // Already admitted on this socket
      if (isRoomMember(socket, roomId)) {
        return admitUserToRoom(socket, room, cleanName);
      }

      // Verify room passcode if configured
      if (room.passcodeHash) {
        if (!passcode || !(await bcrypt.compare(passcode, room.passcodeHash))) {
          return socket.emit("error", { message: "Invalid room passcode." });
        }
      }

      if (room.users.length >= MAX_PARTICIPANTS_PER_ROOM) {
        return socket.emit("error", { message: "Room has reached maximum participant capacity." });
      }
      if (room.pendingJoins.size >= MAX_PENDING_JOINS_PER_ROOM) {
        return socket.emit("error", { message: "Room join queue is full. Try again shortly." });
      }

      clearRoomCleanupTimer(roomId);

      socket.pendingRoomId = roomId;
      socket.userName = cleanName;
      room.pendingJoins.set(socket.id, {
        id: socket.id,
        name: cleanName,
        requestedAt: new Date(),
      });

      socket.emit("join-pending", { roomId, userName: cleanName });
      sendPendingJoinsToHost(room);
    });

    socket.on("leave-waiting", (payload) => {
      if (!checkEventRate("leave-waiting", 10, 30_000)) return;
      const parsed = roomOnlySchema.safeParse(payload || {});
      const targetRoomId = parsed.success ? parsed.data.roomId : socket.pendingRoomId;
      if (!targetRoomId || !rooms.has(targetRoomId)) return;
      const room = rooms.get(targetRoomId);
      if (room.pendingJoins.delete(socket.id)) {
        sendPendingJoinsToHost(room);
      }
      socket.pendingRoomId = null;
    });

    socket.on("review-join", (payload) => {
      if (!checkEventRate("review-join", 30, 30_000)) return;
      const parsed = reviewJoinSchema.safeParse(payload || {});
      if (!parsed.success) return;
      const { roomId, userId: targetSocketId, approved } = parsed.data;
      if (!isRoomHost(socket, roomId)) return;

      const room = rooms.get(roomId);
      const pending = room.pendingJoins.get(targetSocketId);
      if (!pending) return;
      room.pendingJoins.delete(targetSocketId);
      sendPendingJoinsToHost(room);

      const targetSocket = io.sockets.sockets.get(targetSocketId);
      if (!targetSocket) return;

      if (approved) {
        if (room.users.length >= MAX_PARTICIPANTS_PER_ROOM) {
          targetSocket.pendingRoomId = null;
          return targetSocket.emit("join-rejected", {
            roomId,
            message: "Room has reached maximum participant capacity.",
          });
        }
        const plainToken = generateOpaqueToken(32);
        room.approvedMemberHashes.set(hashSecret(plainToken), {
          userId: targetSocket.data.auth.userId,
          expiresAt: Date.now() + ROOM_TOKEN_TTL_MS,
        });
        admitUserToRoom(targetSocket, room, pending.name, plainToken);
      } else {
        targetSocket.pendingRoomId = null;
        targetSocket.emit("join-rejected", {
          roomId,
          message: "The host declined your request to join this room.",
        });
      }
    });

    socket.on("leave-room", (payload) => {
      const parsed = roomOnlySchema.safeParse(payload || {});
      if (!parsed.success) return;
      const { roomId } = parsed.data;
      if (!isRoomMember(socket, roomId)) return;

      const room = rooms.get(roomId);
      const wasHost = isRoomHost(socket, roomId);

      // Invalidate member token on explicit leave
      if (socket.memberTokenHash) {
        room.approvedMemberHashes.delete(socket.memberTokenHash);
        socket.memberTokenHash = null;
      }

      room.users = room.users.filter((u) => u.id !== socket.id);
      socket.leave(roomId);
      socket.roomId = null;

      if (wasHost) {
        clearHostGraceTimer(roomId);
        transferHost(roomId);
      }

      const publicUsers = room.users.map(({ id, name, joinedAt }) => ({ id, name, joinedAt }));
      io.to(roomId).emit("user-left", {
        userId: socket.id,
        users: publicUsers,
        hostId: room.hostId,
      });

      if (room.users.length === 0) startRoomCleanup(roomId);
    });

    socket.on("delete-room", (payload) => {
      if (!checkEventRate("delete-room", 5, 30_000)) return;
      const parsed = roomOnlySchema.safeParse(payload || {});
      if (!parsed.success) return;
      const { roomId } = parsed.data;
      if (!isRoomHost(socket, roomId)) {
        return socket.emit("error", { message: "Only the host can delete this room." });
      }
      destroyRoom(roomId, "Room was deleted by the host.");
    });

    socket.on("kick-user", (payload) => {
      if (!checkEventRate("kick-user", 20, 30_000)) return;
      const parsed = kickUserSchema.safeParse(payload || {});
      if (!parsed.success) return;
      const { targetUserId, roomId } = parsed.data;
      if (!isRoomHost(socket, roomId)) return;

      const room = rooms.get(roomId);
      if (targetUserId === room.hostId) return;

      const targetSocket = io.sockets.sockets.get(targetUserId);
      if (targetSocket) {
        if (targetSocket.memberTokenHash) {
          room.approvedMemberHashes.delete(targetSocket.memberTokenHash);
          targetSocket.memberTokenHash = null;
        }
        // Revoke any tokens for that userId in this room
        const targetUid = targetSocket.data.auth?.userId;
        if (targetUid) {
          for (const [hash, entry] of room.approvedMemberHashes.entries()) {
            if (entry.userId === targetUid) room.approvedMemberHashes.delete(hash);
          }
        }
        targetSocket.emit("kicked", { message: "You have been kicked by the host." });
        targetSocket.leave(roomId);
        targetSocket.roomId = null;
      }

      room.users = room.users.filter((u) => u.id !== targetUserId);
      const publicUsers = room.users.map(({ id, name, joinedAt }) => ({ id, name, joinedAt }));
      io.to(roomId).emit("user-left", {
        userId: targetUserId,
        users: publicUsers,
        hostId: room.hostId,
      });

      if (room.users.length === 0) startRoomCleanup(roomId);
    });

    socket.on("code-change", (payload) => {
      if (!checkEventRate("code-change", 60, 5_000)) return;
      const parsed = codeChangeSchema.safeParse(payload || {});
      if (!parsed.success) {
        return socket.emit("error", {
          message: parsed.error.issues[0]?.message || "Invalid code update.",
        });
      }
      const { fileName, content, roomId } = parsed.data;
      if (!canEditDirectly(socket, roomId)) return denyEdit(socket);
      if (!isValidPath(fileName)) return;

      const room = rooms.get(roomId);
      if (!isPathAllowedByRoom(room, fileName)) {
        return socket.emit("error", { message: "Sensitive file editing is blocked." });
      }

      const files = roomFileSystem.get(roomId);
      if (!files || !Object.hasOwn(files, fileName) || files[fileName].type !== "file") return;

      const prevBytes = Buffer.byteLength(files[fileName].content || "", "utf8");
      const nextBytes = Buffer.byteLength(content, "utf8");
      const quota = checkWorkspaceQuota(files, 0, nextBytes - prevBytes);
      if (!quota.ok) return socket.emit("error", { message: quota.reason });

      files[fileName].content = content;
      socket.to(roomId).emit("code-update", { fileName, content });
      storage.persistRoom?.(roomId);
    });

    socket.on("cursor-change", (payload) => {
      if (!checkEventRate("cursor-change", 80, 5_000)) return;
      const parsed = cursorChangeSchema.safeParse(payload || {});
      if (!parsed.success) return;
      const { position, roomId, fileName } = parsed.data;
      if (!isRoomMember(socket, roomId)) return;
      if (!isValidPath(fileName)) return;

      socket.to(roomId).emit("cursor-update", {
        userId: socket.id,
        userName: socket.userName,
        position,
        fileName,
      });
    });

    socket.on("set-approval-mode", (payload) => {
      if (!checkEventRate("set-approval-mode", 15, 30_000)) return;
      const parsed = setApprovalModeSchema.safeParse(payload || {});
      if (!parsed.success) return;
      const { roomId, enabled } = parsed.data;
      if (!isRoomHost(socket, roomId)) return;

      const room = rooms.get(roomId);
      room.requireApproval = enabled;
      if (!room.requireApproval) {
        room.proposals.clear();
        sendProposalsToHost(room);
      }
      io.to(roomId).emit("approval-mode", { enabled: room.requireApproval });
      storage.persistRoom?.(roomId);
    });

    socket.on("set-sensitive-allowlist", (payload) => {
      if (!checkEventRate("set-sensitive-allowlist", 10, 30_000)) return;
      const parsed = sensitiveAllowlistSchema.safeParse(payload || {});
      if (!parsed.success) return;
      const { roomId, paths } = parsed.data;
      if (!isRoomHost(socket, roomId)) return;

      const room = rooms.get(roomId);
      const valid = paths.filter((p) => isValidPath(p));
      room.allowedSensitivePaths = new Set(valid);
      storage.persistRoom?.(roomId);
      io.to(roomId).emit("sensitive-allowlist-updated", { paths: valid });
    });

    socket.on("submit-proposal", (payload) => {
      if (!checkEventRate("submit-proposal", 20, 30_000)) return;
      const parsed = submitProposalSchema.safeParse(payload || {});
      if (!parsed.success) {
        return socket.emit("error", {
          message: parsed.error.issues[0]?.message || "Proposal is invalid or too large.",
        });
      }
      const { roomId, fileName, content } = parsed.data;
      if (!isRoomMember(socket, roomId) || isRoomHost(socket, roomId)) return;

      const room = rooms.get(roomId);
      if (!room.requireApproval) {
        return socket.emit("error", { message: "Approval mode is off. Edit directly." });
      }
      if (!isValidPath(fileName) || !isPathAllowedByRoom(room, fileName)) {
        return socket.emit("error", { message: "Invalid or restricted file path." });
      }
      if (room.proposals.size >= MAX_PROPOSALS_PER_ROOM) {
        return socket.emit("error", { message: "Proposal queue is full. Wait for host review." });
      }

      const files = roomFileSystem.get(roomId) || createNullProtoMap();
      const file = Object.hasOwn(files, fileName) ? files[fileName] : null;
      if (!file || file.type !== "file") {
        return socket.emit("error", { message: "That file no longer exists." });
      }

      for (const [id, p] of room.proposals) {
        if (p.kind === "edit" && p.fromId === socket.id && p.fileName === fileName) {
          room.proposals.delete(id);
        }
      }

      const proposal = {
        id: uuidv4(),
        kind: "edit",
        fromId: socket.id,
        fromName: socket.userName,
        fileName,
        content,
        baseContent: file.content,
        createdAt: new Date(),
      };
      room.proposals.set(proposal.id, proposal);

      socket.emit("proposal-submitted", {
        proposalId: proposal.id,
        kind: "edit",
        fileName,
      });
      sendProposalsToHost(room);
    });

    socket.on("review-proposal", (payload) => {
      if (!checkEventRate("review-proposal", 30, 30_000)) return;
      const parsed = reviewProposalSchema.safeParse(payload || {});
      if (!parsed.success) return;
      const { roomId, proposalId, approved } = parsed.data;
      if (!isRoomHost(socket, roomId)) return;

      const room = rooms.get(roomId);
      const proposal = room.proposals.get(proposalId);
      if (!proposal) return;

      let applied = false;
      let reason;

      if (proposal.kind === "file-op") {
        if (approved) {
          let result = { ok: false, reason: "Unknown operation." };
          if (proposal.operation === "create-file") {
            result = applyCreateFile(roomId, proposal.fileName, proposal.content);
          } else if (proposal.operation === "create-folder") {
            result = applyCreateFolder(roomId, proposal.fileName);
          } else if (proposal.operation === "delete-item") {
            result = applyDeleteItem(roomId, proposal.fileName);
          } else if (proposal.operation === "rename-item") {
            result = applyRenameItem(roomId, proposal.oldPath, proposal.newPath);
          }
          applied = result.ok;
          if (!result.ok) {
            reason = result.reason;
            socket.emit("error", { message: result.reason });
          }
        }
      } else {
        const files = roomFileSystem.get(roomId) || createNullProtoMap();
        const file = Object.hasOwn(files, proposal.fileName) ? files[proposal.fileName] : null;
        if (approved && file && file.type === "file") {
          const prevBytes = Buffer.byteLength(file.content || "", "utf8");
          const nextBytes = Buffer.byteLength(proposal.content || "", "utf8");
          const quota = checkWorkspaceQuota(files, 0, nextBytes - prevBytes);
          if (!quota.ok) {
            reason = quota.reason;
            socket.emit("error", { message: quota.reason });
          } else {
            file.content = proposal.content;
            applied = true;
            io.to(roomId).emit("code-update", {
              fileName: proposal.fileName,
              content: proposal.content,
            });
            storage.persistRoom?.(roomId);
          }
        } else if (approved) {
          reason = "File no longer exists";
        }
      }

      room.proposals.delete(proposalId);
      io.to(proposal.fromId).emit("proposal-result", {
        proposalId,
        kind: proposal.kind || "edit",
        operation: proposal.operation,
        fileName: proposal.fileName,
        oldPath: proposal.oldPath,
        newPath: proposal.newPath,
        content: proposal.content,
        approved: applied,
        reason,
        reviewedBy: socket.userName,
      });
      sendProposalsToHost(room);
    });

    socket.on("send-chat-message", (payload) => {
      if (!checkEventRate("send-chat-message", 15, 10_000)) return;
      const parsed = chatMessageSchema.safeParse(payload || {});
      if (!parsed.success) return;
      const { message, roomId } = parsed.data;
      if (!isRoomMember(socket, roomId)) return;

      io.to(roomId).emit("chat-message-receive", {
        userId: socket.id,
        userName: socket.userName,
        message,
        timestamp: new Date(),
      });
    });

    socket.on("create-file", (payload) => {
      if (!checkEventRate("create-file", 20, 30_000)) return;
      const parsed = createFileSchema.safeParse(payload || {});
      if (!parsed.success) {
        return socket.emit("error", {
          message: parsed.error.issues[0]?.message || "Invalid file request.",
        });
      }
      const { fileName, content, roomId } = parsed.data;
      if (!isRoomMember(socket, roomId)) return;

      const room = rooms.get(roomId);
      if (!isValidPath(fileName)) {
        return socket.emit("error", { message: "Invalid file path." });
      }
      if (!isPathAllowedByRoom(room, fileName)) {
        return socket.emit("error", {
          message: `"${fileName}" is a sensitive file and is excluded from room sync by default.`,
        });
      }

      const files = roomFileSystem.get(roomId) || createNullProtoMap();
      if (Object.hasOwn(files, fileName)) {
        return socket.emit("error", { message: `"${fileName}" already exists.` });
      }

      if (!canEditDirectly(socket, roomId)) {
        return queueFileOpProposal(socket, roomId, {
          operation: "create-file",
          fileName,
          content,
          itemType: "file",
        });
      }

      const result = applyCreateFile(roomId, fileName, content);
      if (!result.ok) socket.emit("error", { message: result.reason });
    });

    socket.on("create-folder", (payload) => {
      if (!checkEventRate("create-folder", 20, 30_000)) return;
      const parsed = createFolderSchema.safeParse(payload || {});
      if (!parsed.success) {
        return socket.emit("error", {
          message: parsed.error.issues[0]?.message || "Invalid folder request.",
        });
      }
      const { folderName, roomId } = parsed.data;
      if (!isRoomMember(socket, roomId)) return;

      const room = rooms.get(roomId);
      if (!isValidPath(folderName)) {
        return socket.emit("error", { message: "Invalid folder path." });
      }
      if (!isPathAllowedByRoom(room, folderName)) {
        return socket.emit("error", {
          message: `"${folderName}" is a sensitive folder and is excluded from room sync by default.`,
        });
      }

      const files = roomFileSystem.get(roomId) || createNullProtoMap();
      if (Object.hasOwn(files, folderName)) {
        return socket.emit("error", { message: `"${folderName}" already exists.` });
      }

      if (!canEditDirectly(socket, roomId)) {
        return queueFileOpProposal(socket, roomId, {
          operation: "create-folder",
          fileName: folderName,
          itemType: "folder",
        });
      }

      const result = applyCreateFolder(roomId, folderName);
      if (!result.ok) socket.emit("error", { message: result.reason });
    });

    socket.on("delete-item", (payload) => {
      if (!checkEventRate("delete-item", 20, 30_000)) return;
      const parsed = deleteItemSchema.safeParse(payload || {});
      if (!parsed.success) return;
      const { path: itemPath, roomId } = parsed.data;
      if (!isRoomMember(socket, roomId)) return;
      if (!isValidPath(itemPath)) return;

      const files = roomFileSystem.get(roomId) || createNullProtoMap();
      const target = Object.hasOwn(files, itemPath) ? files[itemPath] : null;
      if (!target) {
        return socket.emit("error", { message: `"${itemPath}" no longer exists.` });
      }

      if (!canEditDirectly(socket, roomId)) {
        return queueFileOpProposal(socket, roomId, {
          operation: "delete-item",
          fileName: itemPath,
          itemType: target.type,
          content: target.type === "file" ? target.content : undefined,
        });
      }

      const result = applyDeleteItem(roomId, itemPath);
      if (!result.ok) socket.emit("error", { message: result.reason });
    });

    socket.on("restore-item", (payload) => {
      if (!checkEventRate("restore-item", 15, 30_000)) return;
      const parsed = restoreItemSchema.safeParse(payload || {});
      if (!parsed.success) return;
      const { roomId, trashId } = parsed.data;
      if (!isRoomHost(socket, roomId)) return;

      const room = rooms.get(roomId);
      purgeExpiredTrash(room);
      const idx = room.trash.findIndex((t) => t.id === trashId);
      if (idx === -1) {
        return socket.emit("error", { message: "Deleted item could not be found or expired." });
      }

      const trashEntry = room.trash[idx];
      const files = roomFileSystem.get(roomId) || createNullProtoMap();
      for (const { path: p, item } of trashEntry.entries) {
        if (!Object.hasOwn(files, p)) {
          ensureParentFolders(files, p);
          files[p] = item;
        }
      }
      room.trash.splice(idx, 1);
      io.to(roomId).emit("files-sync", serializeFilesForClient(files));
      storage.persistRoom?.(roomId);
    });

    socket.on("rename-item", (payload) => {
      if (!checkEventRate("rename-item", 20, 30_000)) return;
      const parsed = renameItemSchema.safeParse(payload || {});
      if (!parsed.success) return;
      const { oldPath, newPath, roomId } = parsed.data;
      if (!isRoomMember(socket, roomId)) return;
      if (!isValidPath(oldPath) || !isValidPath(newPath) || oldPath === newPath) {
        return socket.emit("error", { message: "Invalid rename path." });
      }

      const room = rooms.get(roomId);
      if (!isPathAllowedByRoom(room, newPath)) {
        return socket.emit("error", {
          message: `"${newPath}" is a sensitive file and is excluded by default.`,
        });
      }

      const files = roomFileSystem.get(roomId) || createNullProtoMap();
      const target = Object.hasOwn(files, oldPath) ? files[oldPath] : null;
      if (!target) {
        return socket.emit("error", { message: `"${oldPath}" no longer exists.` });
      }
      if (Object.hasOwn(files, newPath)) {
        return socket.emit("error", { message: `"${newPath}" already exists.` });
      }
      if (target.type === "folder" && newPath.startsWith(oldPath + "/")) {
        return socket.emit("error", { message: "Cannot move a folder into itself." });
      }

      if (!canEditDirectly(socket, roomId)) {
        return queueFileOpProposal(socket, roomId, {
          operation: "rename-item",
          fileName: newPath,
          oldPath,
          newPath,
          itemType: target.type,
        });
      }

      const result = applyRenameItem(roomId, oldPath, newPath);
      if (!result.ok) socket.emit("error", { message: result.reason });
    });

    socket.on("disconnect", () => {
      const curIp = ipConnectionCounts.get(ip) || 0;
      if (curIp <= 1) ipConnectionCounts.delete(ip);
      else ipConnectionCounts.set(ip, curIp - 1);

      const curUser = userConnectionCounts.get(userId) || 0;
      if (curUser <= 1) userConnectionCounts.delete(userId);
      else userConnectionCounts.set(userId, curUser - 1);

      if (socket.pendingRoomId && rooms.has(socket.pendingRoomId)) {
        const pendingRoom = rooms.get(socket.pendingRoomId);
        if (pendingRoom.pendingJoins.delete(socket.id)) {
          sendPendingJoinsToHost(pendingRoom);
        }
        socket.pendingRoomId = null;
      }

      if (!socket.roomId || !rooms.has(socket.roomId)) return;

      const roomId = socket.roomId;
      const room = rooms.get(roomId);

      room.users = room.users.filter((u) => u.id !== socket.id);
      const publicUsers = room.users.map(({ id, name, joinedAt }) => ({ id, name, joinedAt }));

      io.to(roomId).emit("user-left", {
        userId: socket.id,
        users: publicUsers,
        hostId: room.hostId,
      });

      if (socket.id === room.hostId && room.users.length > 0) {
        clearHostGraceTimer(roomId);
        const disconnectedHostId = socket.id;
        const timer = setTimeout(() => {
          hostGraceTimers.delete(roomId);
          const currentRoom = rooms.get(roomId);
          if (currentRoom && currentRoom.hostId === disconnectedHostId) {
            transferHost(roomId);
          }
        }, HOST_GRACE_MS);
        hostGraceTimers.set(roomId, timer);
      }

      if (room.users.length === 0) startRoomCleanup(roomId);
    });
  });

  // Periodic housekeeping for expired sessions and rate-limiter buckets
  const housekeepingInterval = setInterval(() => {
    auth.purgeExpiredSessions();
    socketRateLimiter.cleanup();
  }, 60_000);
  housekeepingInterval.unref?.();

  // Global Express error handler (never leaks stack traces or internal paths)
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error("Unhandled HTTP error:", escapeForLog(err?.message || "Unknown error"));
    if (res.headersSent) return;
    res.status(err?.status || 500).json({ error: "Internal server error." });
  });

  function shutdown() {
    clearInterval(housekeepingInterval);
    limiters.shutdown?.();
    for (const t of roomCleanupTimers.values()) clearTimeout(t);
    for (const t of hostGraceTimers.values()) clearTimeout(t);
    roomCleanupTimers.clear();
    hostGraceTimers.clear();
    io.disconnectSockets(true);
    io.close();
    server.close();
    server.closeAllConnections?.();
    storage.close();
  }

  return {
    app,
    server,
    io,
    storage,
    auth,
    sandboxRunner,
    shutdown,
  };
}

module.exports = {
  createCodeSyncApp,
};
