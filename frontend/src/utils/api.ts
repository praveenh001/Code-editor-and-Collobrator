// ⭐ Auto-switch between local and deployed backend
const isLocalHost =
  window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';

const API_BASE_URL =
  import.meta.env.VITE_API_URL ||
  (isLocalHost
    ? 'http://localhost:3001/api'
    : 'https://codesync-bgac.onrender.com/api');

async function parseJsonOrThrow(response: Response) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.message || data.error || `Request failed (${response.status})`);
  }
  return data;
}

export const api = {
  // Room operations
  createRoom: async () => {
    const response = await fetch(`${API_BASE_URL}/rooms/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    });
    return parseJsonOrThrow(response);
  },

  checkRoom: async (roomId: string) => {
    const response = await fetch(`${API_BASE_URL}/rooms/${encodeURIComponent(roomId)}`);
    if (response.status === 404) {
      return { exists: false };
    }
    return parseJsonOrThrow(response);
  },

  // Code execution
  executeCode: async (code: string, language: string, roomId: string, socketId?: string) => {
    const response = await fetch(`${API_BASE_URL}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, language, roomId, socketId })
    });
    return parseJsonOrThrow(response);
  },

  // Health check
  healthCheck: async () => {
    try {
      const response = await fetch(`${API_BASE_URL}/health`);
      return parseJsonOrThrow(response);
    } catch {
      throw new Error('Server is not responding');
    }
  }
};
