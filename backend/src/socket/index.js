import { Server } from 'socket.io';
import { env } from '../config/env.js';
import { DuelRoom } from '../models/DuelRoom.js';
import { User } from '../models/User.js';
import { verifyAccessToken } from '../utils/jwt.js';

let io;

export const initializeSocket = (httpServer) => {
  io = new Server(httpServer, {
    cors: {
      origin: env.corsOrigins,
      credentials: true,
    },
  });

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token) return next(new Error('Authentication required'));

      const payload = verifyAccessToken(token);
      const user = await User.findById(payload.sub).select('_id username tokenVersion');
      if (!user) return next(new Error('User no longer exists'));
      if (payload.tokenVersion !== user.tokenVersion) {
        return next(new Error('Invalid or expired access token'));
      }

      socket.user = user;
      return next();
    } catch {
      return next(new Error('Invalid or expired access token'));
    }
  });

  io.on('connection', (socket) => {
    socket.on('duel:join-room', async (roomCode, acknowledge) => {
      if (typeof roomCode !== 'string' || !roomCode.trim()) return;

      const normalizedRoomCode = roomCode.trim().toUpperCase();
      const room = await DuelRoom.findOne({ roomCode: normalizedRoomCode }).select('participants');
      const isMember = room?.participants.some(
        (participant) => participant.user.toString() === socket.user._id.toString(),
      );

      if (!isMember) {
        if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'Room membership required' });
        return;
      }

      socket.join(`duel:${normalizedRoomCode}`);
      if (typeof acknowledge === 'function') acknowledge({ ok: true });
    });

    socket.on('duel:leave-room', (roomCode) => {
      if (typeof roomCode === 'string' && roomCode.trim()) {
        socket.leave(`duel:${roomCode.trim().toUpperCase()}`);
      }
    });
  });

  return io;
};

export const getSocketServer = () => io;

export const emitToDuelRoom = (roomCode, event, payload) => {
  if (!io) return;
  io.to(`duel:${roomCode.trim().toUpperCase()}`).emit(event, payload);
};
