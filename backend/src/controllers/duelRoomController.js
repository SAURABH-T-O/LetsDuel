import { asyncHandler } from '../utils/asyncHandler.js';
import {
  cancelDuelRoom,
  createDuelRoom,
  createRematchDuelRoom,
  getRoomByCode,
  joinDuelRoom,
  leaveDuelRoom,
  moveTeamSlot,
  startDuelRoom,
} from '../services/duelRoomService.js';
import { emitToDuelRoom } from '../socket/index.js';

export const createRoom = asyncHandler(async (req, res) => {
  const room = await createDuelRoom({
    creator: req.user,
    mode: req.validated.body.mode,
    settings: req.validated.body.settings,
  });

  res.status(201).json({
    success: true,
    data: { room },
  });
});

export const getRoom = asyncHandler(async (req, res) => {
  const room = await getRoomByCode(req.validated.params.roomCode, req.user, {
    preview: req.query.preview === '1',
  });

  res.status(200).json({
    success: true,
    data: { room },
  });
});

export const joinRoom = asyncHandler(async (req, res) => {
  const room = await joinDuelRoom({
    roomCode: req.validated.params.roomCode,
    user: req.user,
  });

  emitToDuelRoom(room.roomCode, 'duel:room-updated', { room });

  res.status(200).json({
    success: true,
    data: { room },
  });
});

export const moveTeam = asyncHandler(async (req, res) => {
  const room = await moveTeamSlot({
    roomCode: req.validated.params.roomCode,
    user: req.user,
    team: req.validated.body.team,
    slot: req.validated.body.slot,
  });

  emitToDuelRoom(room.roomCode, 'duel:room-updated', { room });

  res.status(200).json({
    success: true,
    data: { room },
  });
});

export const startRoom = asyncHandler(async (req, res) => {
  const room = await startDuelRoom({
    roomCode: req.validated.params.roomCode,
    user: req.user,
  });

  emitToDuelRoom(room.roomCode, 'duel:started', { room });

  res.status(200).json({
    success: true,
    data: { room },
  });
});

export const cancelRoom = asyncHandler(async (req, res) => {
  const room = await cancelDuelRoom({
    roomCode: req.validated.params.roomCode,
    user: req.user,
  });

  emitToDuelRoom(room.roomCode, 'duel:cancelled', { room });

  res.status(200).json({
    success: true,
    data: { room },
  });
});

export const leaveRoom = asyncHandler(async (req, res) => {
  const room = await leaveDuelRoom({
    roomCode: req.validated.params.roomCode,
    user: req.user,
  });

  const event = room.status === 'cancelled' ? 'duel:cancelled' : 'duel:room-updated';
  emitToDuelRoom(room.roomCode, event, { room });

  res.status(200).json({
    success: true,
    data: { room },
  });
});

export const rematchRoom = asyncHandler(async (req, res) => {
  const { room, created } = await createRematchDuelRoom({
    roomCode: req.validated.params.roomCode,
    user: req.user,
  });

  if (created) {
    emitToDuelRoom(req.validated.params.roomCode, 'duel:rematch-created', {
      rematchRoomCode: room.roomCode,
    });
  } else {
    emitToDuelRoom(room.roomCode, 'duel:room-updated', { room });
  }

  res.status(created ? 201 : 200).json({
    success: true,
    data: { room },
  });
});