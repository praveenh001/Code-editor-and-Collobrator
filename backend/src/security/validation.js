const { z } = require("zod");

const SUPPORTED_EXECUTION_LANGUAGES = [
  "javascript",
  "python",
  "c",
  "cpp",
  "java",
  "go",
];

const MAX_USERNAME_LEN = 32;
const MAX_PASSCODE_LEN = 64;
const MAX_CHAT_MESSAGE_LEN = 1000;
const MAX_CODE_EXECUTION_BYTES = 64 * 1024; // 64 KB
const MAX_FILE_CONTENT_BYTES = 512 * 1024; // 512 KB

function stripControlChars(str, { allowNewlines = false } = {}) {
  let out = "";
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (allowNewlines && (code === 10 || code === 13 || code === 9)) {
      out += str[i];
      continue;
    }
    if (code >= 32 && code !== 127) {
      out += str[i];
    }
  }
  return out;
}

function sanitizeUserName(raw) {
  if (typeof raw !== "string") return "";
  const cleaned = stripControlChars(raw, { allowNewlines: false })
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.length > MAX_USERNAME_LEN) return "";
  return cleaned;
}

function escapeForLog(raw) {
  if (typeof raw !== "string") return String(raw);
  return stripControlChars(raw, { allowNewlines: false }).slice(0, 200);
}

function sanitizeTerminalOutput(raw, maxBytes = 64 * 1024) {
  if (typeof raw !== "string") return "";
  // Strip ANSI escape sequences and dangerous control chars while keeping \n and \t
  // eslint-disable-next-line no-control-regex
  const noAnsi = raw.replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, "");
  const clean = stripControlChars(noAnsi, { allowNewlines: true });
  const buf = Buffer.from(clean, "utf8");
  if (buf.length <= maxBytes) return clean;
  return (
    buf.subarray(0, maxBytes).toString("utf8") +
    "\n[Output truncated: exceeded maximum output size limit]"
  );
}

const roomIdSchema = z
  .string()
  .trim()
  .min(8)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, "Invalid room ID format");

const tokenSchema = z
  .string()
  .trim()
  .min(16)
  .max(256)
  .regex(/^[A-Za-z0-9_.-]+$/);

const sessionInitSchema = z.object({
  userName: z
    .string()
    .transform((v) => sanitizeUserName(v))
    .refine((v) => v.length >= 1 && v.length <= MAX_USERNAME_LEN, {
      message: `Username must be 1-${MAX_USERNAME_LEN} valid characters`,
    })
    .optional(),
});

const createRoomSchema = z.object({
  passcode: z
    .string()
    .min(4, "Passcode must be at least 4 characters")
    .max(MAX_PASSCODE_LEN, `Passcode must be at most ${MAX_PASSCODE_LEN} characters`)
    .optional()
    .or(z.literal("")),
});

const executeCodeSchema = z.object({
  roomId: roomIdSchema,
  language: z.enum(SUPPORTED_EXECUTION_LANGUAGES),
  code: z
    .string()
    .max(MAX_CODE_EXECUTION_BYTES, "Code payload exceeds maximum allowed size (64 KB)"),
});

const joinRoomSchema = z.object({
  roomId: roomIdSchema,
  userName: z
    .string()
    .transform((v) => sanitizeUserName(v))
    .refine((v) => v.length >= 1 && v.length <= MAX_USERNAME_LEN, {
      message: `Username must be 1-${MAX_USERNAME_LEN} valid characters`,
    }),
  passcode: z.string().max(MAX_PASSCODE_LEN).optional(),
  hostToken: tokenSchema.optional(),
  memberToken: tokenSchema.optional(),
});

const roomOnlySchema = z.object({
  roomId: roomIdSchema,
});

const reviewJoinSchema = z.object({
  roomId: roomIdSchema,
  userId: z.string().trim().min(1).max(128),
  approved: z.boolean(),
});

const kickUserSchema = z.object({
  roomId: roomIdSchema,
  targetUserId: z.string().trim().min(1).max(128),
});

const codeChangeSchema = z.object({
  roomId: roomIdSchema,
  fileName: z.string().min(1).max(260),
  content: z.string().max(MAX_FILE_CONTENT_BYTES, "File exceeds 512 KB limit"),
});

const cursorChangeSchema = z.object({
  roomId: roomIdSchema,
  fileName: z.string().min(1).max(260),
  position: z.object({
    lineNumber: z.number().int().min(1).max(1_000_000),
    column: z.number().int().min(1).max(100_000),
  }),
});

const setApprovalModeSchema = z.object({
  roomId: roomIdSchema,
  enabled: z.boolean(),
});

const submitProposalSchema = z.object({
  roomId: roomIdSchema,
  fileName: z.string().min(1).max(260),
  content: z.string().max(MAX_FILE_CONTENT_BYTES, "Proposal exceeds 512 KB limit"),
});

const reviewProposalSchema = z.object({
  roomId: roomIdSchema,
  proposalId: z.string().trim().min(1).max(128),
  approved: z.boolean(),
});

const chatMessageSchema = z.object({
  roomId: roomIdSchema,
  message: z
    .string()
    .transform((v) => stripControlChars(v, { allowNewlines: true }).trim())
    .refine((v) => v.length >= 1 && v.length <= MAX_CHAT_MESSAGE_LEN, {
      message: `Message must be 1-${MAX_CHAT_MESSAGE_LEN} characters`,
    }),
});

const createFileSchema = z.object({
  roomId: roomIdSchema,
  fileName: z.string().min(1).max(260),
  content: z.string().max(MAX_FILE_CONTENT_BYTES, "File exceeds 512 KB limit").optional().default(""),
});

const createFolderSchema = z.object({
  roomId: roomIdSchema,
  folderName: z.string().min(1).max(260),
});

const deleteItemSchema = z.object({
  roomId: roomIdSchema,
  path: z.string().min(1).max(260),
});

const renameItemSchema = z.object({
  roomId: roomIdSchema,
  oldPath: z.string().min(1).max(260),
  newPath: z.string().min(1).max(260),
});

const restoreItemSchema = z.object({
  roomId: roomIdSchema,
  trashId: z.string().trim().min(1).max(128),
});

const sensitiveAllowlistSchema = z.object({
  roomId: roomIdSchema,
  paths: z.array(z.string().min(1).max(260)).max(20),
});

module.exports = {
  SUPPORTED_EXECUTION_LANGUAGES,
  MAX_USERNAME_LEN,
  MAX_PASSCODE_LEN,
  MAX_CHAT_MESSAGE_LEN,
  MAX_CODE_EXECUTION_BYTES,
  MAX_FILE_CONTENT_BYTES,
  stripControlChars,
  sanitizeUserName,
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
};
