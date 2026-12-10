import { GAME_MODES, ROOM_STATUSES } from '../constants/gameModes.js';
import { DuelRoom } from '../models/DuelRoom.js';
import { AppError } from '../utils/AppError.js';
import { createRoomCode } from '../utils/roomCode.js';
import { selectProblemsForRoom } from './problemService.js';

const participantSnapshot = (user) => ({
  user: user._id,
  username: user.username,
  codeforcesHandle: user.codeforcesHandle,
});

const buildSettings = (settings) => ({
  questionCount: settings.questionCount,
  difficultyMin: settings.difficultyMin,
  difficultyMax: settings.difficultyMax,
  tags: (settings.tags || [])
    .map((tag) => String(tag).trim().toLowerCase())
    .filter((tag) => tag && tag !== 'all'),
  durationMinutes: settings.durationMinutes,
  onlyUnsolved: settings.onlyUnsolved ?? true,
});

export const createDuelRoom = async ({ creator, mode, settings }) => {
  if (mode !== GAME_MODES.TEAM_DUEL) {
    throw new AppError('Only N vs N Team Duel is currently available', 400);
  }

  let roomCode = createRoomCode();

  while (await DuelRoom.exists({ roomCode })) {
    roomCode = createRoomCode();
  }

  const room = await DuelRoom.create({
    roomCode,
    creator: creator._id,
    mode: GAME_MODES.TEAM_DUEL,
    settings: buildSettings(settings),
    participants: [
      {
        ...participantSnapshot(creator),
        team: 'A',
        slot: 0,
        ready: true,
      },
    ],
  });

  await populateRoomDetails(room);

  return room;
};

export const populateRoomDetails = (room) =>
  room.populate([
    { path: 'creator', select: 'username codeforcesHandle' },
    { path: 'problems.problem' },
  ]);

const finalizingRooms = new Map();

export const getRoomByCode = async (roomCode, user, { preview = false } = {}) => {
  const normalizedCode = roomCode.toUpperCase();
  let room = await DuelRoom.findOne({
    roomCode: normalizedCode,
  });

  if (!room) {
    throw new AppError('Duel room not found', 404);
  }

  const isMember = Boolean(
    user &&
      (room.creator.toString() === user._id.toString() ||
        room.participants.some(
          (participant) => participant.user.toString() === user._id.toString(),
        )),
  );

  if (!isMember) {
    if (preview && room.status === ROOM_STATUSES.WAITING) {
      await room.populate('creator', 'username codeforcesHandle');

      return {
        _id: room._id,
        roomCode: room.roomCode,
        creator: room.creator,
        mode: room.mode,
        status: room.status,
        settings: room.settings,
        participantCount: room.participants.length,
      };
    }

    throw new AppError(
      preview && room.status !== ROOM_STATUSES.WAITING
        ? 'This duel room is no longer open for joining'
        : 'Only room participants can view this duel room',
      403,
    );
  }

  room = await finalizeExpiredDuelRoom(room);
  await populateRoomDetails(room);

  return room;
};

const getTeamLastAcceptedMs = (room, team) => {
  const timestamps = [];

  for (const item of room.problems || []) {
    if (item.solvedByTeam === team && item.acceptedAt) {
      timestamps.push(new Date(item.acceptedAt).getTime());
    }
  }

  for (const participant of room.participants || []) {
    if (participant.team === team && participant.lastAcceptedAt) {
      timestamps.push(new Date(participant.lastAcceptedAt).getTime());
    }
  }

  return timestamps.length ? Math.max(...timestamps) : null;
};

const getTeamWrongSubmissions = (room, team) =>
  (room.participants || [])
    .filter((participant) => participant.team === team)
    .reduce((sum, participant) => sum + (participant.wrongSubmissions || 0), 0);

export const resolveWinnerTeam = (room) => {
  if (room.teamAScore !== room.teamBScore) {
    return room.teamAScore > room.teamBScore ? 'A' : 'B';
  }

  const lastAcceptedA = getTeamLastAcceptedMs(room, 'A');
  const lastAcceptedB = getTeamLastAcceptedMs(room, 'B');

  if (lastAcceptedA !== lastAcceptedB) {
    if (lastAcceptedA === null) return 'B';
    if (lastAcceptedB === null) return 'A';
    return lastAcceptedA < lastAcceptedB ? 'A' : 'B';
  }

  const wrongA = getTeamWrongSubmissions(room, 'A');
  const wrongB = getTeamWrongSubmissions(room, 'B');

  if (wrongA !== wrongB) {
    return wrongA < wrongB ? 'A' : 'B';
  }

  return 'DRAW';
};

export const finalizeExpiredDuelRoom = async (room) => {
  if (
    room.status !== ROOM_STATUSES.ACTIVE ||
    !room.endsAt ||
    new Date(room.endsAt).getTime() > Date.now()
  ) {
    return room;
  }

  if (finalizingRooms.has(room.roomCode)) {
    await finalizingRooms.get(room.roomCode);
    const refreshed = await DuelRoom.findById(room._id);
    if (refreshed) {
      room.set(refreshed.toObject());
    }
    return room;
  }

  const finalizePromise = (async () => {
    try {
      const { syncRoomSubmissionsBeforeFinalize } = await import('./submissionService.js');
      await syncRoomSubmissionsBeforeFinalize(room);
    } catch {
      // Do not block contest completion if Codeforces is temporarily unreachable
    }

    if (room.status === ROOM_STATUSES.ACTIVE) {
      room.status = ROOM_STATUSES.COMPLETED;
      room.completedAt = room.endsAt;
      room.winnerTeam = resolveWinnerTeam(room);
      await room.save();
    }
  })().finally(() => {
    finalizingRooms.delete(room.roomCode);
  });

  finalizingRooms.set(room.roomCode, finalizePromise);
  await finalizePromise;
  return room;
};

export const joinDuelRoom = async ({ roomCode, user }) => {
  const room = await DuelRoom.findOne({
    roomCode: roomCode.toUpperCase(),
  });

  if (!room) {
    throw new AppError('Duel room not found', 404);
  }

  if (room.status !== ROOM_STATUSES.WAITING) {
    throw new AppError('Room is not open for joining', 400);
  }

  if (room.mode !== GAME_MODES.TEAM_DUEL) {
    throw new AppError('Only N vs N Team Duel is currently available', 400);
  }

  const alreadyJoined = room.participants.some(
    (participant) =>
      participant.user.toString() === user._id.toString(),
  );

  if (alreadyJoined) {
    await populateRoomDetails(room);
    return room;
  }

  const participant = participantSnapshot(user);

  const teamACount = room.participants.filter(
    (item) => item.team === 'A',
  ).length;

  const teamBCount = room.participants.filter(
    (item) => item.team === 'B',
  ).length;

  // Maximum 8 players per team
  if (teamACount >= 8 && teamBCount >= 8) {
    throw new AppError('Both teams are full', 400);
  }

  participant.team =
    teamACount <= teamBCount ? 'A' : 'B';

  const usedSlots = new Set(
    room.participants
      .filter(
        (item) =>
          item.team === participant.team && Number.isInteger(item.slot),
      )
      .map((item) => item.slot),
  );

  const openSlot = Array.from({ length: 8 }, (_, index) => index).find(
    (slotIndex) => !usedSlots.has(slotIndex),
  );

  if (openSlot === undefined) {
    throw new AppError('Selected team has no open slots', 400);
  }

  participant.slot = openSlot;

  room.participants.push(participant);

  await room.save();
  await populateRoomDetails(room);

  return room;
};

export const moveTeamSlot = async ({
  roomCode,
  user,
  team,
  slot,
}) => {
  const room = await DuelRoom.findOne({
    roomCode: roomCode.toUpperCase(),
  });

  if (!room) {
    throw new AppError('Duel room not found', 404);
  }

  if (room.mode !== GAME_MODES.TEAM_DUEL) {
    throw new AppError(
      'Team movement is only available in Team Duel',
      400,
    );
  }

  if (room.status !== ROOM_STATUSES.WAITING) {
    throw new AppError(
      'Cannot move teams after the contest starts',
      400,
    );
  }

  if (!['A', 'B'].includes(team) || slot < 0 || slot > 7) {
    throw new AppError('Invalid team slot', 400);
  }

  const participant = room.participants.find(
    (item) =>
      item.user.toString() === user._id.toString(),
  );

  if (!participant) {
    throw new AppError('You are not in this room', 403);
  }

  const occupied = room.participants.some(
    (item) =>
      item.team === team &&
      item.slot === slot &&
      item.user.toString() !== user._id.toString(),
  );

  if (occupied) {
    throw new AppError(
      'Team slot is already occupied',
      409,
    );
  }

  participant.team = team;
  participant.slot = slot;

  await room.save();
  await populateRoomDetails(room);

  return room;
};

export const startDuelRoom = async ({ roomCode, user }) => {
  const room = await DuelRoom.findOne({
    roomCode: roomCode.toUpperCase(),
  });

  if (!room) {
    throw new AppError('Duel room not found', 404);
  }

  const isCreator = room.creator.toString() === user._id.toString();

  if (!isCreator) {
    throw new AppError(
      'Only the room creator can start this contest',
      403,
    );
  }

  if (room.status !== ROOM_STATUSES.WAITING) {
    throw new AppError(
      'Room has already started or ended',
      400,
    );
  }

  if (room.mode !== GAME_MODES.TEAM_DUEL) {
    throw new AppError(
      'Only N vs N Team Duel is currently available',
      400,
    );
  }

  const teamACount = room.participants.filter(
    (participant) => participant.team === 'A',
  ).length;

  const teamBCount = room.participants.filter(
    (participant) => participant.team === 'B',
  ).length;

  const totalPlayers = room.participants.length;

  if (totalPlayers < 2 || teamACount === 0 || teamBCount === 0) {
    throw new AppError(
      'At least one player must be assigned to both Team A and Team B',
      400,
    );
  }

  room.problems = await selectProblemsForRoom(
    {
      ...room.settings.toObject(),
      participants: room.participants,
    },
  );

  room.status = ROOM_STATUSES.ACTIVE;
  room.startedAt = new Date();
  room.currentProblemOrder = 1;

  room.endsAt = new Date(
    Date.now() +
      room.settings.durationMinutes * 60 * 1000,
  );

  await room.save();
  await populateRoomDetails(room);

  return room;
};

export const cancelDuelRoom = async ({
  roomCode,
  user,
}) => {
  const room = await DuelRoom.findOne({
    roomCode: roomCode.toUpperCase(),
  });

  if (!room) {
    throw new AppError('Duel room not found', 404);
  }

  if (room.creator.toString() !== user._id.toString()) {
    throw new AppError(
      'Only the creator can cancel this room',
      403,
    );
  }

  if (room.status !== ROOM_STATUSES.WAITING) {
    throw new AppError(
      'Only waiting rooms can be cancelled',
      400,
    );
  }

  room.status = ROOM_STATUSES.CANCELLED;
  room.cancelledAt = new Date();

  await room.save();
  await populateRoomDetails(room);

  return room;
};

export const leaveDuelRoom = async ({ roomCode, user }) => {
  const room = await DuelRoom.findOne({
    roomCode: roomCode.toUpperCase(),
  });

  if (!room) {
    throw new AppError('Duel room not found', 404);
  }

  if (room.status !== ROOM_STATUSES.WAITING) {
    await populateRoomDetails(room);
    return room;
  }

  const beforeCount = room.participants.length;
  room.participants = room.participants.filter(
    (participant) => participant.user.toString() !== user._id.toString(),
  );

  if (room.participants.length !== beforeCount) {
    if (room.creator.toString() === user._id.toString()) {
      if (room.participants.length > 0) {
        room.creator = room.participants[0].user;
      } else {
        room.status = ROOM_STATUSES.CANCELLED;
        room.cancelledAt = new Date();
      }
    }

    await room.save();
  }

  await populateRoomDetails(room);
  return room;
};

export const createRematchDuelRoom = async ({ roomCode, user }) => {
  const room = await DuelRoom.findOne({
    roomCode: roomCode.toUpperCase(),
  });

  if (!room) {
    throw new AppError('Duel room not found', 404);
  }

  const isMember =
    room.creator.toString() === user._id.toString() ||
    room.participants.some(
      (participant) => participant.user.toString() === user._id.toString(),
    );

  if (!isMember) {
    throw new AppError('Only room participants can request a rematch', 403);
  }

  if (
    room.status !== ROOM_STATUSES.COMPLETED &&
    room.status !== ROOM_STATUSES.CANCELLED
  ) {
    throw new AppError(
      'Rematch is only available after a duel ends or is cancelled',
      400,
    );
  }

  if (room.rematchRoomCode) {
    const existingRematch = await DuelRoom.findOne({
      roomCode: room.rematchRoomCode,
    });

    if (existingRematch && existingRematch.status === ROOM_STATUSES.WAITING) {
      const joinedRematch = await joinDuelRoom({
        roomCode: existingRematch.roomCode,
        user,
      });
      return { room: joinedRematch, created: false };
    }
  }

  const newRoom = await createDuelRoom({
    creator: user,
    mode: room.mode,
    settings: room.settings.toObject ? room.settings.toObject() : room.settings,
  });

  room.rematchRoomCode = newRoom.roomCode;
  await room.save();

  return { room: newRoom, created: true };
};
