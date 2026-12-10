const crypto = require("crypto");
const { config } = require("../config/env");

const SESSION_COOKIE_NAME = "codesync_sid";
const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000; // 15 minutes
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const SESSION_IDLE_MS = 2 * 60 * 60 * 1000; // 2 hours inactivity timeout

function hashSecret(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function generateOpaqueToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function signPayload(payloadObj) {
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", config.sessionSecret)
    .update(payloadB64)
    .digest("base64url");
  return `${payloadB64}.${sig}`;
}

function verifySignedToken(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = crypto
    .createHmac("sha256", config.sessionSecret)
    .update(payloadB64)
    .digest("base64url");

  if (!timingSafeEqualStr(sigB64, expectedSig)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.exp !== "number" || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function parseCookieHeader(cookieHeader) {
  const cookies = Object.create(null);
  if (typeof cookieHeader !== "string" || !cookieHeader) return cookies;
  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const idx = pair.indexOf("=");
    if (idx <= 0) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (key && val) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

function createAuthManager(storage) {
  // Active sessions: sessionId -> { sessionId, userId, userName, refreshHash, prevRefreshHash, createdAt, expiresAt, lastActivityAt }
  const sessions = storage.sessions;

  function setSessionCookie(res, cookieToken) {
    res.cookie(SESSION_COOKIE_NAME, cookieToken, {
      httpOnly: true,
      secure: config.isProd,
      sameSite: config.isProd ? "none" : "lax",
      path: "/",
      maxAge: SESSION_TTL_MS,
    });
  }

  function clearSessionCookie(res) {
    res.clearCookie(SESSION_COOKIE_NAME, {
      httpOnly: true,
      secure: config.isProd,
      sameSite: config.isProd ? "none" : "lax",
      path: "/",
    });
  }

  function buildTokensForSession(session) {
    const now = Date.now();
    const accessToken = signPayload({
      typ: "access",
      sid: session.sessionId,
      uid: session.userId,
      jti: generateOpaqueToken(12),
      iat: now,
      exp: now + ACCESS_TOKEN_TTL_MS,
    });
    const cookieToken = signPayload({
      typ: "cookie",
      sid: session.sessionId,
      uid: session.userId,
      iat: now,
      exp: session.expiresAt,
    });
    return { accessToken, cookieToken };
  }

  function issueSession({ userName = "", existingSessionId = null } = {}) {
    // Prevent session fixation: always invalidate any previous session
    if (existingSessionId && sessions.has(existingSessionId)) {
      sessions.delete(existingSessionId);
      storage.deleteSessionRecord?.(existingSessionId);
    }

    const now = Date.now();
    const sessionId = generateOpaqueToken(24);
    const userId = crypto.randomUUID();
    const refreshToken = generateOpaqueToken(32);

    const session = {
      sessionId,
      userId,
      userName,
      refreshHash: hashSecret(refreshToken),
      prevRefreshHash: null,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
      lastActivityAt: now,
    };
    sessions.set(sessionId, session);
    storage.saveSessionRecord?.(session);

    const { accessToken, cookieToken } = buildTokensForSession(session);
    return {
      userId,
      sessionId,
      accessToken,
      refreshToken,
      cookieToken,
      expiresInMs: ACCESS_TOKEN_TTL_MS,
    };
  }

  function rotateSession(refreshToken, existingCookieSessionId = null) {
    if (typeof refreshToken !== "string" && !existingCookieSessionId) {
      return null;
    }

    let matchedSession = null;
    if (typeof refreshToken === "string" && refreshToken.length >= 16) {
      const candidateHash = hashSecret(refreshToken);
      for (const s of sessions.values()) {
        if (timingSafeEqualStr(s.refreshHash, candidateHash)) {
          matchedSession = s;
          break;
        }
        // Detect refresh token reuse -> revoke entire session
        if (s.prevRefreshHash && timingSafeEqualStr(s.prevRefreshHash, candidateHash)) {
          sessions.delete(s.sessionId);
          storage.deleteSessionRecord?.(s.sessionId);
          return null;
        }
      }
    } else if (existingCookieSessionId && sessions.has(existingCookieSessionId)) {
      matchedSession = sessions.get(existingCookieSessionId);
    }

    if (!matchedSession) return null;

    const now = Date.now();
    if (now > matchedSession.expiresAt || now - matchedSession.lastActivityAt > SESSION_IDLE_MS) {
      sessions.delete(matchedSession.sessionId);
      storage.deleteSessionRecord?.(matchedSession.sessionId);
      return null;
    }

    const nextRefreshToken = generateOpaqueToken(32);
    matchedSession.prevRefreshHash = matchedSession.refreshHash;
    matchedSession.refreshHash = hashSecret(nextRefreshToken);
    matchedSession.lastActivityAt = now;
    storage.saveSessionRecord?.(matchedSession);

    const { accessToken, cookieToken } = buildTokensForSession(matchedSession);
    return {
      userId: matchedSession.userId,
      sessionId: matchedSession.sessionId,
      accessToken,
      refreshToken: nextRefreshToken,
      cookieToken,
      expiresInMs: ACCESS_TOKEN_TTL_MS,
    };
  }

  function validateSessionFromTokens({ bearerToken, cookieToken }) {
    const now = Date.now();
    let payload = null;

    if (bearerToken) {
      payload = verifySignedToken(bearerToken);
      if (!payload || payload.typ !== "access") payload = null;
    }

    if (!payload && cookieToken) {
      payload = verifySignedToken(cookieToken);
      if (!payload || payload.typ !== "cookie") payload = null;
    }

    if (!payload || !payload.sid || !payload.uid) return null;

    const session = sessions.get(payload.sid);
    if (!session || session.userId !== payload.uid) return null;

    if (now > session.expiresAt || now - session.lastActivityAt > SESSION_IDLE_MS) {
      sessions.delete(session.sessionId);
      storage.deleteSessionRecord?.(session.sessionId);
      return null;
    }

    session.lastActivityAt = now;
    return {
      userId: session.userId,
      sessionId: session.sessionId,
      userName: session.userName,
    };
  }

  function extractHttpTokens(req) {
    const authHeader = req.headers.authorization;
    let bearerToken = null;
    if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
      bearerToken = authHeader.slice(7).trim();
    }
    const cookieToken = req.cookies?.[SESSION_COOKIE_NAME] || null;
    return { bearerToken, cookieToken };
  }

  function authenticateHttp(req, res, next) {
    // Reject tokens passed in URL query parameters
    if (req.query && (req.query.token || req.query.access_token || req.query.hostToken)) {
      return res.status(400).json({ error: "Authentication tokens must not be passed in URLs." });
    }

    const tokens = extractHttpTokens(req);
    const auth = validateSessionFromTokens(tokens);
    if (!auth) {
      return res.status(401).json({ error: "Authentication required or session expired." });
    }
    req.auth = auth;
    return next();
  }

  function authenticateSocket(socket, next) {
    // Reject tokens passed in query string
    if (socket.handshake.query && (socket.handshake.query.token || socket.handshake.query.hostToken)) {
      return next(new Error("Authentication tokens must not be passed in URLs."));
    }

    const bearerToken =
      typeof socket.handshake.auth?.token === "string"
        ? socket.handshake.auth.token.trim()
        : null;
    const cookies = parseCookieHeader(socket.handshake.headers?.cookie || "");
    const cookieToken = cookies[SESSION_COOKIE_NAME] || null;

    const auth = validateSessionFromTokens({ bearerToken, cookieToken });
    if (!auth) {
      return next(new Error("Authentication required"));
    }

    socket.data.auth = auth;
    return next();
  }

  function revokeSession(sessionId) {
    if (!sessionId) return;
    sessions.delete(sessionId);
    storage.deleteSessionRecord?.(sessionId);
  }

  function purgeExpiredSessions() {
    const now = Date.now();
    for (const [sid, session] of sessions.entries()) {
      if (now > session.expiresAt || now - session.lastActivityAt > SESSION_IDLE_MS) {
        sessions.delete(sid);
        storage.deleteSessionRecord?.(sid);
      }
    }
  }

  return {
    SESSION_COOKIE_NAME,
    ACCESS_TOKEN_TTL_MS,
    SESSION_TTL_MS,
    SESSION_IDLE_MS,
    hashSecret,
    generateOpaqueToken,
    timingSafeEqualStr,
    setSessionCookie,
    clearSessionCookie,
    issueSession,
    rotateSession,
    validateSessionFromTokens,
    extractHttpTokens,
    authenticateHttp,
    authenticateSocket,
    revokeSession,
    purgeExpiredSessions,
  };
}

module.exports = {
  SESSION_COOKIE_NAME,
  hashSecret,
  generateOpaqueToken,
  timingSafeEqualStr,
  parseCookieHeader,
  createAuthManager,
};
