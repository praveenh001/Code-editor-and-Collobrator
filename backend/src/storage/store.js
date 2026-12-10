const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { createNullProtoMap, serializeFilesForClient } = require("../security/filesystem");

function encryptText(plaintext, keyBuf) {
  if (!keyBuf) return plaintext;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", keyBuf, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: encrypted.toString("base64"),
  });
}

function decryptText(payload, keyBuf) {
  if (!keyBuf) return payload;
  const parsed = JSON.parse(payload);
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    keyBuf,
    Buffer.from(parsed.iv, "base64")
  );
  decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(parsed.data, "base64")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

function createStorage({ storageMode = "memory", dbPath, encryptionKey = null }) {
  const rooms = new Map();
  const roomFileSystem = new Map();
  const sessions = new Map();

  let db = null;
  let stmts = null;

  if (storageMode === "sqlite") {
    const { DatabaseSync } = require("node:sqlite");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rooms (
        room_id TEXT PRIMARY KEY,
        meta_json TEXT NOT NULL,
        files_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    stmts = {
      upsertSession: db.prepare(
        "INSERT OR REPLACE INTO sessions (session_id, payload, expires_at) VALUES (?, ?, ?)"
      ),
      deleteSession: db.prepare("DELETE FROM sessions WHERE session_id = ?"),
      purgeExpiredSessions: db.prepare("DELETE FROM sessions WHERE expires_at < ?"),
      loadSessions: db.prepare("SELECT session_id, payload, expires_at FROM sessions"),
      upsertRoom: db.prepare(
        "INSERT OR REPLACE INTO rooms (room_id, meta_json, files_json, updated_at) VALUES (?, ?, ?, ?)"
      ),
      deleteRoom: db.prepare("DELETE FROM rooms WHERE room_id = ?"),
      loadRooms: db.prepare("SELECT room_id, meta_json, files_json, updated_at FROM rooms"),
      purgeOldRooms: db.prepare("DELETE FROM rooms WHERE updated_at < ?"),
    };

    const now = Date.now();
    stmts.purgeExpiredSessions.run(now);
    // Retention policy: purge persisted rooms inactive for > 24 hours on startup
    stmts.purgeOldRooms.run(now - 24 * 60 * 60 * 1000);

    for (const row of stmts.loadSessions.all()) {
      try {
        const s = JSON.parse(decryptText(row.payload, encryptionKey));
        sessions.set(row.session_id, s);
      } catch {
        stmts.deleteSession.run(row.session_id);
      }
    }

    for (const row of stmts.loadRooms.all()) {
      try {
        const meta = JSON.parse(decryptText(row.meta_json, encryptionKey));
        const filesObj = JSON.parse(decryptText(row.files_json, encryptionKey));
        rooms.set(row.room_id, {
          ...meta,
          users: [],
          hostId: null,
          approvedMemberHashes: new Map(meta.approvedMemberHashes || []),
          allowedSensitivePaths: new Set(meta.allowedSensitivePaths || []),
          pendingJoins: new Map(),
          proposals: new Map(),
          trash: [],
        });
        roomFileSystem.set(row.room_id, createNullProtoMap(filesObj));
      } catch {
        stmts.deleteRoom.run(row.room_id);
      }
    }
  }

  function saveSessionRecord(session) {
    if (!stmts) return;
    const payload = encryptText(JSON.stringify(session), encryptionKey);
    stmts.upsertSession.run(session.sessionId, payload, session.expiresAt);
  }

  function deleteSessionRecord(sessionId) {
    if (!stmts) return;
    stmts.deleteSession.run(sessionId);
  }

  function persistRoom(roomId) {
    if (!stmts) return;
    const room = rooms.get(roomId);
    const files = roomFileSystem.get(roomId);
    if (!room) return;
    const meta = {
      id: room.id,
      createdAt: room.createdAt,
      creatorUserId: room.creatorUserId,
      hostUserId: room.hostUserId,
      hostName: room.hostName,
      hostTokenHash: room.hostTokenHash,
      passcodeHash: room.passcodeHash || null,
      requireApproval: room.requireApproval,
      approvedMemberHashes: Array.from(room.approvedMemberHashes.entries()),
      allowedSensitivePaths: Array.from(room.allowedSensitivePaths || []),
    };
    const metaEnc = encryptText(JSON.stringify(meta), encryptionKey);
    const filesEnc = encryptText(JSON.stringify(serializeFilesForClient(files || {})), encryptionKey);
    stmts.upsertRoom.run(roomId, metaEnc, filesEnc, Date.now());
  }

  function removePersistedRoom(roomId) {
    if (!stmts) return;
    stmts.deleteRoom.run(roomId);
  }

  function close() {
    if (db) {
      db.close();
      db = null;
    }
  }

  return {
    rooms,
    roomFileSystem,
    sessions,
    saveSessionRecord,
    deleteSessionRecord,
    persistRoom,
    removePersistedRoom,
    close,
  };
}

module.exports = {
  createStorage,
  encryptText,
  decryptText,
};
