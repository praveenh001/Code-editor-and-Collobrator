import { useEffect, useState, useCallback } from 'react';
import { io, Socket } from 'socket.io-client';
import { api, getAccessToken } from '../utils/api';

interface UseSocketReturn {
  socket: Socket | null;
  isConnected: boolean;
  error: string | null;
}

const getServerUrl = () => {
  if (import.meta.env.VITE_SOCKET_URL) {
    return import.meta.env.VITE_SOCKET_URL;
  }
  const isLocalHost =
    window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  return isLocalHost
    ? 'http://localhost:3001'
    : 'https://codesync-bgac.onrender.com';
};

const useSocket = (serverUrl: string = getServerUrl()): UseSocketReturn => {
  const [socket, setSocket] = useState<Socket | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connect = useCallback(async () => {
    try {
      await api.ensureSession();

      const newSocket = io(serverUrl, {
        transports: ['websocket', 'polling'],
        withCredentials: true,
        auth: (cb) => {
          cb({ token: getAccessToken() });
        },
        timeout: 45000,
        reconnectionAttempts: 5,
        autoConnect: true,
      });

      newSocket.on('connect', () => {
        setIsConnected(true);
        setError(null);
      });

      newSocket.on('disconnect', () => {
        setIsConnected(false);
      });

      newSocket.on('connect_error', async (err) => {
        if (err?.message === 'Authentication required') {
          const ok = await api.refreshSession();
          if (ok) {
            newSocket.connect();
            return;
          }
          try {
            await api.initSession();
            newSocket.connect();
            return;
          } catch {
            // fall through to error state
          }
        }
        if (!newSocket.active) {
          setError('Failed to connect to server');
        }
      });

      newSocket.io.on('reconnect_failed', () => {
        setError('Failed to connect to server');
      });

      setSocket(newSocket);
      return newSocket;
    } catch {
      setError('Failed to initialize socket connection');
      return null;
    }
  }, [serverUrl]);

  useEffect(() => {
    let active = true;
    let instance: Socket | null = null;

    connect().then((sock) => {
      if (!active) {
        sock?.disconnect();
        return;
      }
      instance = sock;
    });

    return () => {
      active = false;
      if (instance) {
        instance.disconnect();
      }
    };
  }, [connect]);

  return { socket, isConnected, error };
};

export default useSocket;
