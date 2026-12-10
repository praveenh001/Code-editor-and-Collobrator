const fs = require("fs");
const path = require("path");
const { MAX_FILE_CONTENT_BYTES } = require("./validation");

const MAX_PATH_LENGTH = 260;
const MAX_SEGMENT_LENGTH = 100;
const MAX_FOLDER_DEPTH = 10;
const MAX_ITEMS_PER_ROOM = 100;
const MAX_WORKSPACE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_TRASH_ITEMS = 20;
const TRASH_TTL_MS = 15 * 60 * 1000;

const RESERVED_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "tostring",
  "valueof",
  "hasownproperty",
  "isprototypeof",
  "propertyisenumerable",
  "tolocalestring",
]);

const SENSITIVE_BASENAME_PATTERNS = [
  /^\.env(\..+)?$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.netrc$/i,
  /^\.htpasswd$/i,
  /^\.pgpass$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^authorized_keys$/i,
  /^known_hosts$/i,
  /^credentials(\..*)?$/i,
  /^service[-_]?account.*\.json$/i,
  /.*\.(pem|key|p12|pfx|jks|keystore|kdbx|sqlite|sqlite3|db)$/i,
  /(^|[._-])(secret|secrets|token|tokens|apikey|api_key|private[_-]?key|password|passwd)([._-]|$)/i,
];

const SENSITIVE_FOLDER_SEGMENTS = new Set([
  ".git",
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
]);

// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS_REGEX = /[\x00-\x1f\x7f\\:<>\"|?*]/;

function isValidPath(rawPath) {
  if (typeof rawPath !== "string") return false;
  if (rawPath.length === 0 || rawPath.length > MAX_PATH_LENGTH) return false;
  if (rawPath !== rawPath.trim()) return false;
  if (rawPath.startsWith("/") || rawPath.endsWith("/")) return false;
  if (UNSAFE_CHARS_REGEX.test(rawPath)) return false;

  // Reject encoded traversal sequences like %2e%2e or %2f or %5c
  if (/%(?:2e|2f|5c|00)/i.test(rawPath)) return false;

  const segments = rawPath.split("/");
  if (segments.length > MAX_FOLDER_DEPTH) return false;

  for (const seg of segments) {
    if (!seg || seg.length > MAX_SEGMENT_LENGTH) return false;
    if (seg === "." || seg === "..") return false;
    if (seg.endsWith(".") && seg.replace(/\./g, "") === "") return false;
    if (RESERVED_KEYS.has(seg.toLowerCase())) return false;
    if (seg !== seg.trim()) return false;
  }

  return true;
}

function isSensitivePath(filePath) {
  if (typeof filePath !== "string") return true;
  const segments = filePath.split("/");
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (SENSITIVE_FOLDER_SEGMENTS.has(seg.toLowerCase())) {
      return true;
    }
  }
  const baseName = segments[segments.length - 1] || "";
  return SENSITIVE_BASENAME_PATTERNS.some((re) => re.test(baseName));
}

function isPathAllowedByRoom(room, filePath) {
  if (!isSensitivePath(filePath)) return true;
  if (!room || !room.allowedSensitivePaths) return false;
  return room.allowedSensitivePaths.has(filePath);
}

function createNullProtoMap(initial = {}) {
  const map = Object.create(null);
  for (const [k, v] of Object.entries(initial)) {
    if (isValidPath(k)) {
      map[k] = v;
    }
  }
  return map;
}

function getWorkspaceStats(files) {
  let itemCount = 0;
  let totalBytes = 0;
  for (const key of Object.keys(files)) {
    itemCount++;
    const item = files[key];
    if (item && item.type === "file" && typeof item.content === "string") {
      totalBytes += Buffer.byteLength(item.content, "utf8");
    }
  }
  return { itemCount, totalBytes };
}

function checkWorkspaceQuota(files, addedItems = 0, byteDelta = 0) {
  const { itemCount, totalBytes } = getWorkspaceStats(files);
  if (itemCount + addedItems > MAX_ITEMS_PER_ROOM) {
    return {
      ok: false,
      reason: `Workspace item limit reached (max ${MAX_ITEMS_PER_ROOM} files/folders).`,
    };
  }
  if (totalBytes + byteDelta > MAX_WORKSPACE_BYTES) {
    return {
      ok: false,
      reason: `Workspace storage limit exceeded (max ${Math.round(
        MAX_WORKSPACE_BYTES / (1024 * 1024)
      )} MB).`,
    };
  }
  return { ok: true };
}

function countMissingParentFolders(files, itemPath) {
  const parts = itemPath.split("/");
  let missing = 0;
  for (let i = 1; i < parts.length; i++) {
    const folderPath = parts.slice(0, i).join("/");
    if (!Object.hasOwn(files, folderPath)) {
      missing++;
    }
  }
  return missing;
}

function ensureParentFolders(files, itemPath) {
  const parts = itemPath.split("/");
  for (let i = 1; i < parts.length; i++) {
    const folderPath = parts.slice(0, i).join("/");
    if (!Object.hasOwn(files, folderPath)) {
      files[folderPath] = {
        name: parts[i - 1],
        type: "folder",
        children: Object.create(null),
        expanded: true,
        createdAt: new Date(),
      };
    }
  }
}

function serializeFilesForClient(files) {
  const plain = {};
  for (const key of Object.keys(files)) {
    plain[key] = files[key];
  }
  return plain;
}

/**
 * Stages a single file into a fresh isolated temp directory with symlink
 * escape prevention, canonical path verification, and atomic file creation.
 */
function stageSingleCodeFileSecurely(baseTempRoot, relativeFileName, content) {
  if (!isValidPath(relativeFileName)) {
    throw new Error("Invalid file name for execution staging");
  }
  if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_FILE_CONTENT_BYTES) {
    throw new Error("Code payload exceeds size limit");
  }

  fs.mkdirSync(baseTempRoot, { recursive: true, mode: 0o700 });
  const runDir = fs.mkdtempSync(path.join(baseTempRoot, "run-"));
  const realRoot = fs.realpathSync(runDir);

  const targetPath = path.resolve(realRoot, relativeFileName);
  if (
    targetPath !== realRoot &&
    !targetPath.startsWith(realRoot + path.sep)
  ) {
    fs.rmSync(realRoot, { recursive: true, force: true });
    throw new Error("Path traversal detected during execution staging");
  }

  // Verify no parent segment inside realRoot is a symlink
  const parentDir = path.dirname(targetPath);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const realParent = fs.realpathSync(parentDir);
  if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) {
    fs.rmSync(realRoot, { recursive: true, force: true });
    throw new Error("Symlink escape detected during execution staging");
  }

  const statParent = fs.lstatSync(realParent);
  if (statParent.isSymbolicLink()) {
    fs.rmSync(realRoot, { recursive: true, force: true });
    throw new Error("Symbolic link directory rejected");
  }

  // Exclusive atomic creation ('wx') prevents TOCTOU race/symlink overwrite
  const fd = fs.openSync(targetPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }

  return {
    runDir: realRoot,
    filePath: targetPath,
    cleanup: () => {
      try {
        fs.rmSync(realRoot, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup
      }
    },
  };
}

module.exports = {
  MAX_PATH_LENGTH,
  MAX_SEGMENT_LENGTH,
  MAX_FOLDER_DEPTH,
  MAX_ITEMS_PER_ROOM,
  MAX_WORKSPACE_BYTES,
  MAX_TRASH_ITEMS,
  TRASH_TTL_MS,
  isValidPath,
  isSensitivePath,
  isPathAllowedByRoom,
  createNullProtoMap,
  getWorkspaceStats,
  checkWorkspaceQuota,
  countMissingParentFolders,
  ensureParentFolders,
  serializeFilesForClient,
  stageSingleCodeFileSecurely,
};
