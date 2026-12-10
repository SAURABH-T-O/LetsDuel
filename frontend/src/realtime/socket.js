import { io } from 'socket.io-client';
import { getApiOrigin, refreshAccessToken } from '../api';
import { getAuthToken } from '../utils/session';

export function connectDuelRoomSocket(roomCode, handlers = {}) {
  let retriedRefresh = false;

  const socket = io(getApiOrigin(), {
    transports: ['websocket', 'polling'],
    withCredentials: true,
    auth: (cb) => cb({ token: getAuthToken() }),
  });

  const normalizedRoomCode = roomCode?.trim().toUpperCase();

  socket.on('connect', () => {
    retriedRefresh = false;
    if (normalizedRoomCode) socket.emit('duel:join-room', normalizedRoomCode);
  });

  socket.on('connect_error', async (err) => {
    if (!retriedRefresh && err?.message?.toLowerCase().includes('token')) {
      retriedRefresh = true;
      const refreshed = await refreshAccessToken();
      if (refreshed) {
        socket.connect();
      }
    }
  });

  socket.on('duel:room-updated', handlers.onRoomUpdated || (() => {}));
  socket.on('duel:started', handlers.onDuelStarted || (() => {}));
  socket.on('duel:cancelled', handlers.onDuelCancelled || (() => {}));
  socket.on('duel:rematch-created', handlers.onRematchCreated || (() => {}));
  socket.on('submission:synced', handlers.onSubmissionSynced || (() => {}));
  socket.on('tournament:updated', handlers.onTournamentUpdated || (() => {}));

  return () => {
    if (normalizedRoomCode) socket.emit('duel:leave-room', normalizedRoomCode);
    socket.disconnect();
  };
}
