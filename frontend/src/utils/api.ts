// Auto-switch between local and deployed backend
const isLocalHost =
  window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';

const API_BASE_URL =
  import.meta.env.VITE_API_URL ||
  (isLocalHost
    ? 'http://localhost:3001/api'
    : 'https://codesync-bgac.onrender.com/api');

// Store short-lived tokens strictly in JS memory (never localStorage)
let inMemoryAccessToken: string | null = null;
let inMemoryRefreshToken: string | null = null;
let sessionPromise: Promise<void> | null = null;
const authListeners = new Set<() => void>();

export const getAccessToken = (): string | null => inMemoryAccessToken;

export const onAuthTokenChange = (cb: () => void): (() => void) => {
  authListeners.add(cb);
  return () => authListeners.delete(cb);
};

function notifyAuthChange() {
  authListeners.forEach((cb) => cb());
}

async function parseJsonOrThrow(response: Response) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errMsg =
      (typeof data.message === 'string' && data.message) ||
      (typeof data.error === 'string' && data.error) ||
      (typeof data.output === 'string' && data.output) ||
      `Request failed (${response.status})`;
    throw new Error(errMsg);
  }
  return data;
}

async function authorizedFetch(
  url: string,
  init: RequestInit = {},
  allowRetry = true
): Promise<Response> {
  if (!inMemoryAccessToken) {
    await api.ensureSession();
  }

  const headers = new Headers(init.headers || {});
  if (!headers.has('Content-Type') && init.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (inMemoryAccessToken) {
    headers.set('Authorization', `Bearer ${inMemoryAccessToken}`);
  }
  headers.set('X-Requested-With', 'CodeSync');

  const response = await fetch(url, {
    ...init,
    headers,
    credentials: 'include',
  });

  if (response.status === 401 && allowRetry) {
    const refreshed = await api.refreshSession();
    if (refreshed) {
      return authorizedFetch(url, init, false);
    }
  }
  return response;
}

export const api = {
  initSession: async (userName?: string) => {
    const response = await fetch(`${API_BASE_URL}/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'CodeSync' },
      credentials: 'include',
      body: JSON.stringify(userName ? { userName } : {}),
    });
    const data = await parseJsonOrThrow(response);
    inMemoryAccessToken = data.accessToken || null;
    inMemoryRefreshToken = data.refreshToken || null;
    notifyAuthChange();
    return data;
  },

  refreshSession: async (): Promise<boolean> => {
    try {
      const response = await fetch(`${API_BASE_URL}/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'CodeSync' },
        credentials: 'include',
        body: JSON.stringify(
          inMemoryRefreshToken ? { refreshToken: inMemoryRefreshToken } : {}
        ),
      });
      if (!response.ok) {
        inMemoryAccessToken = null;
        inMemoryRefreshToken = null;
        return false;
      }
      const data = await response.json();
      inMemoryAccessToken = data.accessToken || null;
      inMemoryRefreshToken = data.refreshToken || null;
      notifyAuthChange();
      return Boolean(inMemoryAccessToken);
    } catch {
      return false;
    }
  },

  ensureSession: async () => {
    if (inMemoryAccessToken) return;
    if (sessionPromise) return sessionPromise;

    sessionPromise = (async () => {
      const refreshed = await api.refreshSession();
      if (!refreshed) {
        await api.initSession();
      }
    })().finally(() => {
      sessionPromise = null;
    });

    return sessionPromise;
  },

  logout: async () => {
    try {
      await authorizedFetch(`${API_BASE_URL}/auth/logout`, { method: 'POST' }, false);
    } finally {
      inMemoryAccessToken = null;
      inMemoryRefreshToken = null;
      notifyAuthChange();
    }
  },

  // Room operations
  createRoom: async (passcode?: string) => {
    const response = await authorizedFetch(`${API_BASE_URL}/rooms/create`, {
      method: 'POST',
      body: JSON.stringify(passcode ? { passcode } : {}),
    });
    return parseJsonOrThrow(response);
  },

  checkRoom: async (roomId: string) => {
    const response = await authorizedFetch(
      `${API_BASE_URL}/rooms/${encodeURIComponent(roomId)}`
    );
    if (response.status === 404) {
      return { exists: false, requiresPasscode: false };
    }
    return parseJsonOrThrow(response);
  },

  deleteRoom: async (roomId: string) => {
    const response = await authorizedFetch(
      `${API_BASE_URL}/rooms/${encodeURIComponent(roomId)}`,
      { method: 'DELETE' }
    );
    return parseJsonOrThrow(response);
  },

  // Code execution (identity & room membership verified server-side via session)
  executeCode: async (code: string, language: string, roomId: string) => {
    const response = await authorizedFetch(`${API_BASE_URL}/execute`, {
      method: 'POST',
      body: JSON.stringify({ code, language, roomId }),
    });
    return parseJsonOrThrow(response);
  },

  // Health check
  healthCheck: async () => {
    try {
      const response = await fetch(`${API_BASE_URL}/health`, { credentials: 'include' });
      return parseJsonOrThrow(response);
    } catch {
      throw new Error('Server is not responding');
    }
  },
};
