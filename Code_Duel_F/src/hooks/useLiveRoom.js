import { useCallback, useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';

const api = import.meta.env.VITE_API_URL || 'http://localhost:4000';

export function useLiveRoom(roomId, user) {
  const socketRef = useRef(null);
  const [room, setRoom] = useState(null);
  const [error, setError] = useState(null);
  const [online, setOnline] = useState([]);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    if (!roomId || !user) return;
    const socket = io(api + '/live', {
      transports: ['websocket'],
      auth: done => user.getIdToken().then(token => done({ token, roomId })).catch(() => done({})),
    });
    socketRef.current = socket;
    let revision = -1;
    socket.on('state', data => {
      if ((data.revision || 0) < revision) return;
      revision = data.revision || 0;
      setConnected(true);
      setError(null);
      setRoom({ ...data, clockOffset: data.serverTime - Date.now() });
    });
    socket.on('presence', setOnline);
    socket.on('closed', () => setError('Room closed.'));
    socket.on('connect_error', err => setError(err.message));
    socket.on('disconnect', () => {
      setConnected(false);
      setOnline([]);
    });
    return () => {
      socket.removeAllListeners();
      socket.disconnect();
      socketRef.current = null;
    };
  }, [roomId, user]);

  const send = useCallback(async (action, payload = {}) => {
    const socket = socketRef.current;
    const token = action === 'submit' ? await user.getIdToken() : undefined;
    if (!socket?.connected) throw Error('Room disconnected. Please reconnect.');
    const reply = await socket.timeout(action === 'submit' ? 65000 : 10000)
      .emitWithAck('action', { ...payload, action, token });
    if (!reply.ok) throw Error(reply.error);
    return reply.verdict;
  }, [user]);

  return { room, error, online, connected, send };
}
