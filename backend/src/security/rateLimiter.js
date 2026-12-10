const rateLimit = require("express-rate-limit");
const { MemoryStore } = rateLimit;

function getClientIp(req) {
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function createHttpLimiters({ isTest = false } = {}) {
  const multiplier = isTest ? 5 : 1;
  const stores = [];
  const makeStore = () => {
    const store = new MemoryStore();
    stores.push(store);
    return store;
  };

  const globalApiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 120 * multiplier,
    standardHeaders: true,
    legacyHeaders: false,
    store: makeStore(),
    message: { error: "Too many requests. Please slow down and try again shortly." },
  });

  const authLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 25 * multiplier,
    standardHeaders: true,
    legacyHeaders: false,
    store: makeStore(),
    message: { error: "Too many authentication attempts. Please wait a minute." },
  });

  const createRoomLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 15 * multiplier,
    standardHeaders: true,
    legacyHeaders: false,
    store: makeStore(),
    keyGenerator: (req) => `${req.auth?.userId || "anon"}:${getClientIp(req)}`,
    message: { error: "Room creation limit reached. Please try again later." },
  });

  const checkRoomLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30 * multiplier,
    standardHeaders: true,
    legacyHeaders: false,
    store: makeStore(),
    keyGenerator: (req) => `${req.auth?.userId || "anon"}:${getClientIp(req)}`,
    message: { error: "Too many room lookup requests. Please wait before trying again." },
  });

  const executeLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 20 * multiplier,
    standardHeaders: true,
    legacyHeaders: false,
    store: makeStore(),
    keyGenerator: (req) => `${req.auth?.userId || getClientIp(req)}`,
    message: {
      output: "Execution quota exceeded. Please wait a few minutes before running more code.",
      exitCode: 1,
      error: true,
    },
  });

  const shutdown = () => {
    for (const s of stores) {
      s.shutdown();
    }
  };

  return {
    globalApiLimiter,
    authLimiter,
    createRoomLimiter,
    checkRoomLimiter,
    executeLimiter,
    shutdown,
  };
}

class SlidingWindowRateLimiter {
  constructor() {
    this.buckets = new Map();
  }

  consume(key, maxEvents, windowMs) {
    const now = Date.now();
    let entry = this.buckets.get(key);
    if (!entry) {
      entry = [];
      this.buckets.set(key, entry);
    }
    const cutoff = now - windowMs;
    while (entry.length > 0 && entry[0] <= cutoff) {
      entry.shift();
    }
    if (entry.length >= maxEvents) {
      return false;
    }
    entry.push(now);
    return true;
  }

  cleanup(maxAgeMs = 5 * 60 * 1000) {
    const cutoff = Date.now() - maxAgeMs;
    for (const [k, arr] of this.buckets.entries()) {
      if (arr.length === 0 || arr[arr.length - 1] <= cutoff) {
        this.buckets.delete(k);
      }
    }
  }
}

module.exports = {
  createHttpLimiters,
  SlidingWindowRateLimiter,
};
