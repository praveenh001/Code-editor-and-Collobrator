// server.js
const express = require("express");
const http = require("http");
const socketIo = require("socket.io");
const cors = require("cors");
const { v4: uuidv4 } = require("uuid");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const tmp = require("tmp");

const app = express();
const server = http.createServer(app);

const allowedOrigins = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
  "https://codesync-1-0.onrender.com",
  ...(process.env.CLIENT_URL ? [process.env.CLIENT_URL] : []),
];

const io = socketIo(server, {
  cors: {
    origin: allowedOrigins,
    methods: ["GET", "POST"],
    credentials: true,
  },
});

app.use(
  cors({
    origin: allowedOrigins,
    credentials: true,
  })
);
app.use(express.json());

// In-memory storage
const rooms = new Map();
const roomFileSystem = new Map();
const roomCleanupTimers = new Map();

// --- Health Check ---
app.get("/api/health", (req, res) => {
  res.json({ status: "Server running fine 🚀" });
});

// --- Create New Room ---
app.post("/api/rooms/create", (req, res) => {
  const roomId = uuidv4().substring(0, 8);

  rooms.set(roomId, {
    id: roomId,
    users: [],
    createdAt: new Date(),
    hostId: null,
    hostName: null,
    hostToken: null, // secret that proves host identity on reconnect
    approvedTokens: new Set(), // tokens for approved participants (survives tab refresh)
    pendingJoins: new Map(),   // socketId -> { id, name, requestedAt }
    requireApproval: false, // when true, non-host edits need host approval
    proposals: new Map(), // proposalId -> proposal
  });

  // Default file
  roomFileSystem.set(roomId, {
    "main.js": {
      name: "main.js",
      content:
        '// Welcome to CodeSync!\nconsole.log("Hello, world from CodeSync!");',
      type: "file",
    },
  });

  console.log(`✅ Room ${roomId} created`);
  res.json({ roomId, message: "Room created successfully" });
});

// --- Check Room Exists ---
app.get("/api/rooms/:roomId", (req, res) => {
  const { roomId } = req.params;
  if (rooms.has(roomId)) {
    res.json({ exists: true });
  } else {
    res.status(404).json({ exists: false, message: "Room not found" });
  }
});

// --- Execute Code ---
app.post("/api/execute", (req, res) => {
  const { code, language, roomId, socketId } = req.body || {};

  if (!roomId || !rooms.has(roomId)) {
    return res.status(404).json({ error: "Room not found" });
  }
  if (typeof code !== "string" || typeof language !== "string") {
    return res.status(400).json({
      output: "Invalid execution request: code and language must be strings.",
      exitCode: 1,
      error: true,
    });
  }

  let activeProcess = null;
  let output = "";
  let errorOutput = "";
  let finished = false;
  const cleanupPaths = [];

  const cleanup = () => {
    for (const p of cleanupPaths) {
      try {
        fs.rmSync(p, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors for files that were never created
      }
    }
  };

  const finish = (finalOutput, exitCode, isError) => {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);
    cleanup();

    const runnerSocket = socketId ? io.sockets.sockets.get(socketId) : null;
    if (runnerSocket && runnerSocket.roomId === roomId) {
      runnerSocket.to(roomId).emit("code-executed", {
        output: finalOutput,
        exitCode,
        executedBy: runnerSocket.userName,
      });
    } else {
      io.to(roomId).emit("code-executed", {
        output: finalOutput,
        exitCode,
      });
    }

    res.json({
      output: finalOutput,
      exitCode,
      error: isError ?? exitCode !== 0,
    });
  };

  const timeout = setTimeout(() => {
    if (activeProcess) {
      try {
        activeProcess.kill();
      } catch {
        // Ignore kill error if process already exited
      }
    }
    finish(output + (errorOutput ? "\n" + errorOutput : "") + "\n[Execution timed out after 10 seconds]", 1, true);
  }, 10000);

  const attachRuntimeHandlers = (proc, label) => {
    activeProcess = proc;
    proc.stdout?.on("data", (d) => (output += d.toString()));
    proc.stderr?.on("data", (d) => (errorOutput += d.toString()));
    proc.on("error", (err) => {
      finish(`Failed to start ${label}: ${err.message}`, 1, true);
    });
    proc.on("close", (exitCode) => {
      const codeNum = exitCode ?? 1;
      const combined = output + (errorOutput ? (output ? "\n" : "") + errorOutput : "");
      finish(combined, codeNum, codeNum !== 0);
    });
  };

  try {
    if (language === "javascript") {
      attachRuntimeHandlers(spawn("node", ["-e", code]), "node");
    } else if (language === "python") {
      const cmd = process.platform === "win32" ? "python" : "python3";
      attachRuntimeHandlers(spawn(cmd, ["-c", code]), cmd);
    } else if (language === "c" || language === "cpp") {
      const isCpp = language === "cpp";
      const tmpFile = tmp.fileSync({ postfix: isCpp ? ".cpp" : ".c" });
      cleanupPaths.push(tmpFile.name);
      fs.writeFileSync(tmpFile.name, code);

      const exeFile = tmp.tmpNameSync({
        postfix: process.platform === "win32" ? ".exe" : "",
      });
      cleanupPaths.push(exeFile);

      const compiler = isCpp ? "g++" : "gcc";
      const compile = spawn(compiler, [tmpFile.name, "-o", exeFile]);
      activeProcess = compile;

      compile.stderr.on("data", (d) => (errorOutput += d.toString()));
      compile.on("error", (err) => {
        finish(`Failed to start ${compiler}: ${err.message}`, 1, true);
      });
      compile.on("close", (codeVal) => {
        if (finished) return;
        if (codeVal !== 0) {
          return finish("Compilation failed:\n" + errorOutput, codeVal ?? 1, true);
        }
        errorOutput = "";
        attachRuntimeHandlers(spawn(exeFile), exeFile);
      });
    } else if (language === "java") {
      const tmpDir = tmp.dirSync({ unsafeCleanup: true });
      cleanupPaths.push(tmpDir.name);
      const javaFile = path.join(tmpDir.name, "Main.java");
      fs.writeFileSync(javaFile, code);

      const compile = spawn("javac", [javaFile]);
      activeProcess = compile;
      compile.stderr.on("data", (d) => (errorOutput += d.toString()));
      compile.on("error", (err) => {
        finish(`Failed to start javac: ${err.message}`, 1, true);
      });
      compile.on("close", (cCode) => {
        if (finished) return;
        if (cCode !== 0) {
          return finish("Compilation failed:\n" + errorOutput, cCode ?? 1, true);
        }
        errorOutput = "";
        attachRuntimeHandlers(spawn("java", ["-cp", tmpDir.name, "Main"]), "java");
      });
    } else if (language === "go") {
      const tmpFile = tmp.fileSync({ postfix: ".go" });
      cleanupPaths.push(tmpFile.name);
      fs.writeFileSync(tmpFile.name, code);

      attachRuntimeHandlers(spawn("go", ["run", tmpFile.name]), "go");
    } else {
      finish("Unsupported language: " + language, 1, true);
    }
  } catch (err) {
    finish("Execution error: " + err.message, 1, true);
  }
});

// --- Approval & room helpers ---
const MAX_PROPOSAL_SIZE = 1024 * 1024; // 1 MB
const hostGraceTimers = new Map();

function isValidPath(p) {
  if (typeof p !== "string") return false;
  const trimmed = p.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.endsWith("/")) return false;
  return trimmed.split("/").every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

function ensureParentFolders(files, itemPath) {
  const parts = itemPath.split("/");
  for (let i = 1; i < parts.length; i++) {
    const folderPath = parts.slice(0, i).join("/");
    if (!files[folderPath]) {
      files[folderPath] = {
        name: parts[i - 1],
        type: "folder",
        children: {},
        expanded: true,
        createdAt: new Date(),
      };
    }
  }
}

function clearHostGraceTimer(roomId) {
  if (hostGraceTimers.has(roomId)) {
    clearTimeout(hostGraceTimers.get(roomId));
    hostGraceTimers.delete(roomId);
  }
}

function sendPendingJoinsToHost(room) {
  if (room.hostId) {
    io.to(room.hostId).emit("pending-joins-sync", Array.from(room.pendingJoins.values()));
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

function transferHost(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  if (room.users.length > 0) {
    const nextHost = room.users[0];
    room.hostId = nextHost.id;
    room.hostName = nextHost.name;
    room.hostToken = uuidv4();
    io.to(nextHost.id).emit("host-token", { roomId, hostToken: room.hostToken });
    sendProposalsToHost(room);
    sendPendingJoinsToHost(room);
  } else {
    room.hostId = null;
    room.hostName = null;
    room.hostToken = null;
    rejectAllPendingJoins(room, "The host left the room.");
  }
  io.to(roomId).emit("users-list", {
    users: room.users,
    hostId: room.hostId,
  });
}

// Host can always edit. Others can edit directly only when approval mode is off.
function canEditDirectly(socket, roomId) {
  const room = rooms.get(roomId);
  if (!room || socket.roomId !== roomId) return false;
  return !room.requireApproval || socket.id === room.hostId;
}

function denyEdit(socket) {
  socket.emit("error", {
    message: "Host approval is required. Submit your changes for review instead.",
  });
}

function proposalList(room) {
  return Array.from(room.proposals.values());
}

function sendProposalsToHost(room) {
  if (room.hostId) io.to(room.hostId).emit("proposals-sync", proposalList(room));
}

function applyCreateFile(roomId, fileName, content = "") {
  if (!isValidPath(fileName)) return { ok: false, reason: "Invalid file path." };
  if (!roomFileSystem.has(roomId)) roomFileSystem.set(roomId, {});
  const files = roomFileSystem.get(roomId);
  if (files[fileName]) return { ok: false, reason: `"${fileName}" already exists.` };

  ensureParentFolders(files, fileName);
  const baseName = fileName.split("/").pop();
  files[fileName] = {
    name: baseName,
    content: typeof content === "string" ? content : "",
    type: "file",
    createdAt: new Date(),
  };
  io.to(roomId).emit("file-created", { fileName, file: files[fileName] });
  return { ok: true };
}

function applyCreateFolder(roomId, folderName) {
  if (!isValidPath(folderName)) return { ok: false, reason: "Invalid folder path." };
  if (!roomFileSystem.has(roomId)) roomFileSystem.set(roomId, {});
  const files = roomFileSystem.get(roomId);
  if (files[folderName]) return { ok: false, reason: `"${folderName}" already exists.` };

  ensureParentFolders(files, folderName);
  const baseName = folderName.split("/").pop();
  files[folderName] = {
    name: baseName,
    type: "folder",
    children: {},
    expanded: true,
    createdAt: new Date(),
  };
  io.to(roomId).emit("folder-created", {
    folderName,
    folder: files[folderName],
  });
  return { ok: true };
}

function applyDeleteItem(roomId, itemPath) {
  if (!isValidPath(itemPath) || !roomFileSystem.has(roomId)) {
    return { ok: false, reason: "Invalid path." };
  }
  const files = roomFileSystem.get(roomId);
  if (!files[itemPath]) {
    return { ok: false, reason: `"${itemPath}" no longer exists.` };
  }
  const room = rooms.get(roomId);

  Object.keys(files).forEach((key) => {
    if (key === itemPath || key.startsWith(itemPath + "/")) {
      delete files[key];
    }
  });

  if (room) {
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
  return { ok: true };
}

function applyRenameItem(roomId, oldPath, newPath) {
  if (!isValidPath(oldPath) || !isValidPath(newPath) || oldPath === newPath) {
    return { ok: false, reason: "Invalid rename path." };
  }
  if (!roomFileSystem.has(roomId)) {
    return { ok: false, reason: "Workspace not found." };
  }
  const files = roomFileSystem.get(roomId);
  const room = rooms.get(roomId);
  const target = files[oldPath];
  if (!target) {
    return { ok: false, reason: `"${oldPath}" no longer exists.` };
  }
  if (files[newPath]) {
    return { ok: false, reason: `"${newPath}" already exists.` };
  }
  if (target.type === "folder" && newPath.startsWith(oldPath + "/")) {
    return { ok: false, reason: "Cannot move a folder into itself." };
  }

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

  if (room) {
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
  }

  io.to(roomId).emit("item-renamed", { oldPath, newPath });
  return { ok: true };
}

function queueFileOpProposal(socket, roomId, fields) {
  const room = rooms.get(roomId);
  if (!room || socket.roomId !== roomId) return;

  // Deduplicate identical pending file-op proposals from the same user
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

function admitUserToRoom(socket, room, cleanName, memberToken) {
  const roomId = room.id;

  socket.pendingRoomId = null;
  socket.join(roomId);
  socket.roomId = roomId;
  socket.userName = cleanName;

  if (room.hostId === socket.id) {
    socket.emit("host-token", { roomId, hostToken: room.hostToken });
  } else if (memberToken) {
    socket.memberToken = memberToken;
    socket.emit("member-token", { roomId, memberToken });
  }

  // Cancel cleanup
  if (roomCleanupTimers.has(roomId)) {
    clearTimeout(roomCleanupTimers.get(roomId));
    roomCleanupTimers.delete(roomId);
  }

  // Add user
  if (!room.users.find((u) => u.id === socket.id)) {
    room.users.push({ id: socket.id, name: cleanName, joinedAt: new Date() });
  }

  socket.emit("join-approved", {
    roomId,
    userName: cleanName,
    memberToken: socket.memberToken,
  });

  // Send files + user list + host + approval state
  socket.emit("files-sync", roomFileSystem.get(roomId) || {});
  socket.emit("users-list", {
    users: room.users,
    hostId: room.hostId,
  });
  socket.emit("approval-mode", { enabled: room.requireApproval });
  if (room.hostId === socket.id) {
    socket.emit("proposals-sync", proposalList(room));
    sendPendingJoinsToHost(room);
  }

  socket.to(roomId).emit("user-joined", {
    user: { id: socket.id, name: cleanName },
    users: room.users,
    hostId: room.hostId,
  });
}

// --- Socket.IO Events ---
io.on("connection", (socket) => {
  console.log("User connected:", socket.id);

  // Join room
  socket.on("join-room", (payload) => {
    const { roomId, userName, hostToken, memberToken } = payload || {};
    if (!roomId || !rooms.has(roomId)) {
      socket.emit("error", { message: "Room not found" });
      return;
    }
    const cleanName = typeof userName === "string" ? userName.trim() : "";
    if (!cleanName) {
      socket.emit("error", { message: "A valid username is required" });
      return;
    }

    const room = rooms.get(roomId);

    if (!room.hostId) {
      // First user becomes host and receives a secret token
      room.hostId = socket.id;
      room.hostName = cleanName;
      room.hostToken = uuidv4();
      clearHostGraceTimer(roomId);
      return admitUserToRoom(socket, room, cleanName);
    }

    if (hostToken && hostToken === room.hostToken) {
      // Host reconnect: proven by token, NOT by display name
      room.hostId = socket.id;
      room.hostName = cleanName;
      clearHostGraceTimer(roomId);
      console.log(`🔄 Host reconnected → new hostId = ${socket.id}`);
      return admitUserToRoom(socket, room, cleanName);
    }

    if (memberToken && room.approvedTokens.has(memberToken)) {
      // Approved participant refresh-reconnect
      return admitUserToRoom(socket, room, cleanName, memberToken);
    }

    // Already inside this room
    if (socket.roomId === roomId) {
      return admitUserToRoom(socket, room, cleanName, socket.memberToken);
    }

    // Cancel room cleanup if someone is waiting to join
    if (roomCleanupTimers.has(roomId)) {
      clearTimeout(roomCleanupTimers.get(roomId));
      roomCleanupTimers.delete(roomId);
    }

    // New participant: queue for host approval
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

  // Waiting user cancels join request
  socket.on("leave-waiting", (payload) => {
    const { roomId } = payload || {};
    const targetRoomId = roomId || socket.pendingRoomId;
    if (!targetRoomId || !rooms.has(targetRoomId)) return;
    const room = rooms.get(targetRoomId);
    if (room.pendingJoins.delete(socket.id)) {
      sendPendingJoinsToHost(room);
    }
    socket.pendingRoomId = null;
  });

  // Host approves or rejects a pending join request
  socket.on("review-join", (payload) => {
    const { roomId, userId, approved } = payload || {};
    const room = rooms.get(roomId);
    if (!room || socket.id !== room.hostId) return; // host only

    const pending = room.pendingJoins.get(userId);
    if (!pending) return;
    room.pendingJoins.delete(userId);
    sendPendingJoinsToHost(room);

    const targetSocket = io.sockets.sockets.get(userId);
    if (!targetSocket) return;

    if (approved) {
      const token = uuidv4();
      room.approvedTokens.add(token);
      admitUserToRoom(targetSocket, room, pending.name, token);
    } else {
      targetSocket.pendingRoomId = null;
      targetSocket.emit("join-rejected", {
        roomId,
        message: "The host declined your request to join this room.",
      });
    }
  });

  // Explicit leave
  socket.on("leave-room", (payload) => {
    const { roomId } = payload || {};
    if (!roomId || !rooms.has(roomId) || socket.roomId !== roomId) return;

    const room = rooms.get(roomId);
    room.users = room.users.filter((u) => u.id !== socket.id);

    socket.leave(roomId);
    socket.roomId = null;

    if (socket.id === room.hostId) {
      clearHostGraceTimer(roomId);
      transferHost(roomId);
    }

    io.to(roomId).emit("user-left", {
      userId: socket.id,
      users: room.users,
      hostId: room.hostId,
    });

    if (room.users.length === 0) startRoomCleanup(roomId);
  });

  // Kick user
  socket.on("kick-user", (payload) => {
    const { targetUserId, roomId } = payload || {};
    if (!roomId || !rooms.has(roomId)) return;
    const room = rooms.get(roomId);

    // Only host can kick non-host users
    if (socket.id === room.hostId && targetUserId && targetUserId !== room.hostId) {
      const targetSocket = io.sockets.sockets.get(targetUserId);
      if (targetSocket) {
        if (targetSocket.memberToken) {
          room.approvedTokens.delete(targetSocket.memberToken);
          targetSocket.memberToken = null;
        }
        targetSocket.emit("kicked", { message: "You have been kicked by the host." });
        targetSocket.leave(roomId);
        targetSocket.roomId = null;
      }

      room.users = room.users.filter((u) => u.id !== targetUserId);

      io.to(roomId).emit("user-left", {
        userId: targetUserId,
        users: room.users,
        hostId: room.hostId,
      });

      if (room.users.length === 0) startRoomCleanup(roomId);
    }
  });

  // Code change
  socket.on("code-change", (payload) => {
    const { fileName, content, roomId } = payload || {};
    if (!canEditDirectly(socket, roomId)) return denyEdit(socket);
    if (typeof fileName !== "string" || typeof content !== "string") return;
    if (!roomFileSystem.has(roomId)) roomFileSystem.set(roomId, {});
    const files = roomFileSystem.get(roomId);
    if (files[fileName] && files[fileName].type === "file") {
      files[fileName].content = content;
      socket.to(roomId).emit("code-update", { fileName, content });
    }
  });

  // Cursor change
  socket.on("cursor-change", (payload) => {
    const { position, roomId, fileName } = payload || {};
    if (!roomId || !rooms.has(roomId) || socket.roomId !== roomId) return;
    socket.to(roomId).emit("cursor-update", {
      userId: socket.id,
      userName: socket.userName,
      position,
      fileName,
    });
  });

  // Host toggles approval mode
  socket.on("set-approval-mode", (payload) => {
    const { roomId, enabled } = payload || {};
    const room = rooms.get(roomId);
    if (!room || socket.id !== room.hostId) return; // host only
    room.requireApproval = !!enabled;
    if (!room.requireApproval) {
      room.proposals.clear(); // nothing left to approve once the mode is off
      sendProposalsToHost(room);
    }
    io.to(roomId).emit("approval-mode", { enabled: room.requireApproval });
  });

  // Participant submits their draft of a file for review
  socket.on("submit-proposal", (payload) => {
    const { roomId, fileName, content } = payload || {};
    const room = rooms.get(roomId);
    if (!room || socket.roomId !== roomId) return;
    if (socket.id === room.hostId) return; // host edits directly
    if (!room.requireApproval) {
      return socket.emit("error", { message: "Approval mode is off. Edit directly." });
    }
    if (typeof content !== "string" || content.length > MAX_PROPOSAL_SIZE) {
      return socket.emit("error", { message: "Proposal is invalid or too large." });
    }
    const files = roomFileSystem.get(roomId) || {};
    const file = files[fileName];
    if (!file || file.type !== "file") {
      return socket.emit("error", { message: "That file no longer exists." });
    }

    // One pending edit proposal per (user, file): a new submit replaces the old one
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
      baseContent: file.content, // what the shared file looked like when submitted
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

  // Host approves or rejects a proposal
  socket.on("review-proposal", (payload) => {
    const { roomId, proposalId, approved } = payload || {};
    const room = rooms.get(roomId);
    if (!room || socket.id !== room.hostId) return; // host only, enforced server-side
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
      const files = roomFileSystem.get(roomId) || {};
      const file = files[proposal.fileName];
      if (approved && file && file.type === "file") {
        file.content = proposal.content;
        applied = true;
        // Everyone (including the proposer) gets the approved content
        io.to(roomId).emit("code-update", {
          fileName: proposal.fileName,
          content: proposal.content,
        });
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

  // Chat message
  socket.on("send-chat-message", (payload) => {
    const { message, roomId } = payload || {};
    if (!roomId || !rooms.has(roomId) || socket.roomId !== roomId) return;
    if (typeof message !== "string" || !message.trim()) return;
    io.to(roomId).emit("chat-message-receive", {
      userId: socket.id,
      userName: socket.userName,
      message,
      timestamp: new Date()
    });
  });

  // Create file
  socket.on("create-file", (payload) => {
    const { fileName, content = "", roomId } = payload || {};
    if (!roomId || !rooms.has(roomId) || socket.roomId !== roomId) return;
    if (!isValidPath(fileName)) {
      return socket.emit("error", { message: "Invalid file path." });
    }
    const files = roomFileSystem.get(roomId) || {};
    if (files[fileName]) {
      return socket.emit("error", { message: `"${fileName}" already exists.` });
    }

    if (!canEditDirectly(socket, roomId)) {
      const cleanContent = typeof content === "string" ? content : "";
      return queueFileOpProposal(socket, roomId, {
        operation: "create-file",
        fileName,
        content: cleanContent,
        itemType: "file",
      });
    }

    const result = applyCreateFile(roomId, fileName, content);
    if (!result.ok) socket.emit("error", { message: result.reason });
  });

  // Create folder
  socket.on("create-folder", (payload) => {
    const { folderName, roomId } = payload || {};
    if (!roomId || !rooms.has(roomId) || socket.roomId !== roomId) return;
    if (!isValidPath(folderName)) {
      return socket.emit("error", { message: "Invalid folder path." });
    }
    const files = roomFileSystem.get(roomId) || {};
    if (files[folderName]) {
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

  // DELETE item (folder + all children)
  socket.on("delete-item", (payload) => {
    const { path: itemPath, roomId } = payload || {};
    if (!roomId || !rooms.has(roomId) || socket.roomId !== roomId) return;
    if (!isValidPath(itemPath)) return;
    const files = roomFileSystem.get(roomId) || {};
    const target = files[itemPath];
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

  // Rename
  socket.on("rename-item", (payload) => {
    const { oldPath, newPath, roomId } = payload || {};
    if (!roomId || !rooms.has(roomId) || socket.roomId !== roomId) return;
    if (!isValidPath(oldPath) || !isValidPath(newPath) || oldPath === newPath) return;
    const files = roomFileSystem.get(roomId) || {};
    const target = files[oldPath];
    if (!target) {
      return socket.emit("error", { message: `"${oldPath}" no longer exists.` });
    }
    if (files[newPath]) {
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

  // Disconnect
  socket.on("disconnect", () => {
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

    io.to(roomId).emit("user-left", {
      userId: socket.id,
      users: room.users,
      hostId: room.hostId,
    });

    // Give host a brief grace window to reconnect (e.g. page refresh) before transferring host
    if (socket.id === room.hostId && room.users.length > 0) {
      clearHostGraceTimer(roomId);
      const disconnectedHostId = socket.id;
      const timer = setTimeout(() => {
        hostGraceTimers.delete(roomId);
        const currentRoom = rooms.get(roomId);
        if (currentRoom && currentRoom.hostId === disconnectedHostId) {
          transferHost(roomId);
        }
      }, 15000);
      hostGraceTimers.set(roomId, timer);
    }

    if (room.users.length === 0) startRoomCleanup(roomId);
  });
});

// Room cleanup
function startRoomCleanup(roomId) {
  if (roomCleanupTimers.has(roomId)) return;

  console.log(`⏳ Room ${roomId} empty. Cleanup in 5 minutes...`);

  const timer = setTimeout(() => {
    const room = rooms.get(roomId);
    if (room && room.users.length === 0) {
      clearHostGraceTimer(roomId);
      rooms.delete(roomId);
      roomFileSystem.delete(roomId);
      roomCleanupTimers.delete(roomId);
      console.log(`🗑 Room ${roomId} deleted.`);
    }
  }, 300000);

  roomCleanupTimers.set(roomId, timer);
}

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
  console.log(`📡 Socket.IO ready`);
});
