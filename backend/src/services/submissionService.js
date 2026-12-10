import {
  GAME_MODES,
  ROOM_STATUSES,
  SUBMISSION_STATUSES,
} from '../constants/gameModes.js';
import { DuelRoom } from '../models/DuelRoom.js';
import { Problem } from '../models/Problem.js';
import { Submission } from '../models/Submission.js';
import {
  findAcceptedCodeforcesSubmission,
  getCodeforcesSubmissionDate,
  getCodeforcesUserSubmissions,
  isCodeforcesSubmissionForProblem,
  mapCodeforcesVerdictToStatus,
} from './codeforcesService.js';
import { AppError } from '../utils/AppError.js';
import { emitToDuelRoom } from '../socket/index.js';
import {
  finalizeExpiredDuelRoom,
  populateRoomDetails,
  resolveWinnerTeam,
} from './duelRoomService.js';

const DEFAULT_SUBMISSION_FETCH_COUNT = 100;
const AUTO_SYNC_FETCH_COUNT = 50;
const AUTO_SYNC_INTERVAL_MS = 4000;
const WRONG_SUBMISSION_PENALTY = 10;

const syncingRoomLocks = new Map();

const withRoomSyncLock = async (roomCode, task) => {
  const key = roomCode.toUpperCase();
  const previous = syncingRoomLocks.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  syncingRoomLocks.set(key, next);
  try {
    return await next;
  } finally {
    if (syncingRoomLocks.get(key) === next) {
      syncingRoomLocks.delete(key);
    }
  }
};

export const buildRoomSyncPayload = (room) => ({
  id: room._id,
  roomCode: room.roomCode,
  status: room.status,
  participants: room.participants,
  problems: room.problems,
  winnerTeam: room.winnerTeam,
  currentProblemOrder: room.currentProblemOrder,
  teamAScore: room.teamAScore,
  teamBScore: room.teamBScore,
  completedAt: room.completedAt,
});

const getParticipant = (room, userId) => {
  return room.participants.find(
    (participant) => participant.user.toString() === userId.toString(),
  );
};

const isSubmissionInsideRoomWindow = ({ submission, room }) => {
  const submittedAt = getCodeforcesSubmissionDate(submission);
  if (!submittedAt) return false;

  const submittedAtMs = submittedAt.getTime();
  const startedAtMs = room.startedAt
    ? new Date(room.startedAt).getTime()
    : 0;
  const endsAtMs = room.endsAt
    ? new Date(room.endsAt).getTime()
    : Number.POSITIVE_INFINITY;

  return submittedAtMs >= startedAtMs && submittedAtMs <= endsAtMs;
};

const toSubmissionDocument = ({
  room,
  user,
  problem,
  codeforcesHandle,
  submission,
}) => {
  const status = mapCodeforcesVerdictToStatus(submission.verdict);
  const submittedAt = getCodeforcesSubmissionDate(submission);

  return {
    room: room._id,
    user: user._id,
    problem: problem._id,
    codeforcesSubmissionId: submission.id,
    codeforcesHandle,
    programmingLanguage: submission.programmingLanguage || null,
    status,
    verdict: submission.verdict || null,
    submittedAt,
    relativeTimeSeconds: submission.relativeTimeSeconds ?? null,
    passedTestCount: submission.passedTestCount ?? null,
    timeConsumedMillis: submission.timeConsumedMillis ?? null,
    memoryConsumedBytes: submission.memoryConsumedBytes ?? null,
    pointsAwarded: 0,
    penaltyApplied: 0,
    checkedAt: new Date(),
    raw: submission,
  };
};

const upsertCodeforcesSubmission = async (payload) => {
  const existingSubmission = await Submission.findOne({
    room: payload.room,
    user: payload.user,
    problem: payload.problem,
    codeforcesSubmissionId: payload.codeforcesSubmissionId,
  });

  if (existingSubmission) {
    existingSubmission.set({
      programmingLanguage: payload.programmingLanguage,
      status: payload.status,
      verdict: payload.verdict,
      submittedAt: payload.submittedAt,
      relativeTimeSeconds: payload.relativeTimeSeconds,
      passedTestCount: payload.passedTestCount,
      timeConsumedMillis: payload.timeConsumedMillis,
      memoryConsumedBytes: payload.memoryConsumedBytes,
      checkedAt: payload.checkedAt,
      raw: payload.raw,
    });

    await existingSubmission.save();

    return {
      submission: existingSubmission,
      created: false,
    };
  }

  const createdSubmission = await Submission.create(payload);

  return {
    submission: createdSubmission,
    created: true,
  };
};

const getRelevantCodeforcesSubmissions = async ({
  handle,
  problem,
  room,
  count,
}) => {
  const codeforcesSubmissions = await getCodeforcesUserSubmissions({
    handle,
    from: 1,
    count,
    verifyHandle: false,
  });

  return codeforcesSubmissions
    .filter(
      (submission) =>
        isCodeforcesSubmissionForProblem(submission, problem) &&
        isSubmissionInsideRoomWindow({ submission, room }),
    )
    .sort(
      (submissionA, submissionB) =>
        submissionA.creationTimeSeconds -
        submissionB.creationTimeSeconds,
    );
};

const syncParticipantSubmissions = async ({
  room,
  userId,
  codeforcesHandle,
  problem,
  relevantSubmissions,
}) => {
  const syncedSubmissions = [];

  for (const codeforcesSubmission of relevantSubmissions) {
    const payload = toSubmissionDocument({
      room,
      user: { _id: userId },
      problem,
      codeforcesHandle,
      submission: codeforcesSubmission,
    });

    const result = await upsertCodeforcesSubmission(payload);

    syncedSubmissions.push({
      submission: result.submission,
      created: result.created,
    });
  }

  return syncedSubmissions;
};

const syncParticipantsSubmissionsForProblem = async ({
  room,
  problem,
  participants,
  count = DEFAULT_SUBMISSION_FETCH_COUNT,
}) => {
  const syncedSubmissions = [];

  for (const participant of participants) {
    const relevantSubmissions = await getRelevantCodeforcesSubmissions({
      handle: participant.codeforcesHandle,
      problem,
      room,
      count,
    });

    const participantSynced = await syncParticipantSubmissions({
      room,
      userId: participant.user,
      codeforcesHandle: participant.codeforcesHandle,
      problem,
      relevantSubmissions,
    });

    syncedSubmissions.push(...participantSynced);
  }

  return syncedSubmissions;
};

const getProblemWinner = async ({ room, problem }) => {
  const acceptedSubmissions = await Submission.find({
    room: room._id,
    problem: problem._id,
    status: SUBMISSION_STATUSES.ACCEPTED,
  }).sort({ submittedAt: 1 });

  return acceptedSubmissions[0] || null;
};

const applySubmissionScoring = async ({
  room,
  problem,
  roomProblem,
  syncedSubmissions,
}) => {
  const firstAcceptedSubmission = await getProblemWinner({
    room,
    problem,
  });

  const allSubmissions = [...syncedSubmissions].sort(
    (a, b) =>
      new Date(a.submission.submittedAt).getTime() -
      new Date(b.submission.submittedAt).getTime(),
  );

  if (!allSubmissions.length && !(firstAcceptedSubmission && !roomProblem.solvedByTeam)) {
    return {
      pointsAwarded: 0,
      penaltyApplied: 0,
      accepted: Boolean(firstAcceptedSubmission),
      locked: Boolean(firstAcceptedSubmission),
      winnerUserId: firstAcceptedSubmission?.user || null,
    };
  }

  let pointsAwarded = 0;
  let penaltyApplied = 0;

  for (const item of allSubmissions) {
    const submission = item.submission;

    if (
      firstAcceptedSubmission &&
      new Date(submission.submittedAt).getTime() >
        new Date(firstAcceptedSubmission.submittedAt).getTime()
    ) {
      continue;
    }

    const participant = getParticipant(room, submission.user);

    if (!participant) continue;

    if (
      submission.status === SUBMISSION_STATUSES.ACCEPTED &&
      submission.codeforcesSubmissionId ===
        firstAcceptedSubmission?.codeforcesSubmissionId
    ) {
      if (submission.pointsAwarded === 0) {
        participant.score += roomProblem.points;
        participant.solvedCount += 1;
        participant.lastAcceptedAt = submission.submittedAt;

        submission.pointsAwarded = roomProblem.points;
        await submission.save();

        pointsAwarded += roomProblem.points;
      }

      continue;
    }

    if (
      submission.status !== SUBMISSION_STATUSES.ACCEPTED &&
      submission.status !== SUBMISSION_STATUSES.RUNNING &&
      submission.penaltyApplied === 0
    ) {
      participant.score -= WRONG_SUBMISSION_PENALTY;
      participant.wrongSubmissions += 1;

      if (participant.team === 'A') room.teamAScore -= WRONG_SUBMISSION_PENALTY;
      if (participant.team === 'B') room.teamBScore -= WRONG_SUBMISSION_PENALTY;

      submission.penaltyApplied = WRONG_SUBMISSION_PENALTY;
      await submission.save();

      penaltyApplied += WRONG_SUBMISSION_PENALTY;
    }
  }

  if (firstAcceptedSubmission && !roomProblem.solvedByTeam) {
    const winner = getParticipant(room, firstAcceptedSubmission.user);
    if (winner) {
      roomProblem.solvedByTeam = winner.team;
      roomProblem.acceptedAt = firstAcceptedSubmission.submittedAt || new Date();

      if (winner.team === 'A') room.teamAScore += roomProblem.points;
      if (winner.team === 'B') room.teamBScore += roomProblem.points;

      if (room.currentProblemOrder >= room.problems.length) {
        room.status = ROOM_STATUSES.COMPLETED;
        room.completedAt = roomProblem.acceptedAt;
        room.winnerTeam = resolveWinnerTeam(room);
      } else {
        room.currentProblemOrder += 1;
      }
    }
  }

  await room.save();

  return {
    pointsAwarded,
    penaltyApplied,
    accepted: Boolean(firstAcceptedSubmission),
    locked: Boolean(firstAcceptedSubmission),
    winnerUserId: firstAcceptedSubmission?.user || null,
  };
};

export const syncRoomSubmissionsBeforeFinalize = async (
  room,
  { count = DEFAULT_SUBMISSION_FETCH_COUNT } = {},
) => {
  const roomProblem = room.problems.find(
    (item) => item.order === room.currentProblemOrder && !item.solvedByTeam,
  );

  if (!roomProblem) return room;

  const problem = await Problem.findById(roomProblem.problem);
  if (!problem) return room;

  const syncedSubmissions = [];
  for (const participant of room.participants) {
    try {
      const participantSynced = await syncParticipantsSubmissionsForProblem({
        room,
        problem,
        participants: [participant],
        count,
      });
      syncedSubmissions.push(...participantSynced);
    } catch {
      // Continue syncing remaining participants even if one handle fails
    }
  }

  await applySubmissionScoring({
    room,
    problem,
    roomProblem,
    syncedSubmissions,
  });

  return room;
};

const roomSyncSnapshot = (room) =>
  JSON.stringify({
    status: room.status,
    currentProblemOrder: room.currentProblemOrder,
    teamAScore: room.teamAScore,
    teamBScore: room.teamBScore,
    winnerTeam: room.winnerTeam,
    participants: (room.participants || []).map((participant) => [
      participant.score,
      participant.solvedCount,
      participant.wrongSubmissions,
    ]),
  });

let autoSyncTimer = null;
let autoSyncStopped = true;
let autoSyncRunning = false;

const runActiveDuelSyncPass = async () => {
  if (autoSyncRunning || autoSyncStopped) return;
  autoSyncRunning = true;

  try {
    const activeRooms = await DuelRoom.find({ status: ROOM_STATUSES.ACTIVE }).select(
      '_id roomCode',
    );

    for (const activeRoom of activeRooms) {
      if (autoSyncStopped) break;

      try {
        await withRoomSyncLock(activeRoom.roomCode, async () => {
          const room = await DuelRoom.findById(activeRoom._id);
          if (!room || room.status !== ROOM_STATUSES.ACTIVE) return;

          const before = roomSyncSnapshot(room);

          if (room.endsAt && new Date(room.endsAt).getTime() <= Date.now()) {
            await finalizeExpiredDuelRoom(room);
          } else {
            await syncRoomSubmissionsBeforeFinalize(room, {
              count: AUTO_SYNC_FETCH_COUNT,
            });
          }

          if (roomSyncSnapshot(room) !== before) {
            await populateRoomDetails(room);
            emitToDuelRoom(room.roomCode, 'submission:synced', {
              room: buildRoomSyncPayload(room),
            });
          }
        });
      } catch (error) {
        console.warn(`[AutoSync] Failed syncing room ${activeRoom.roomCode}:`, error.message);
      }
    }
  } catch (error) {
    console.warn('[AutoSync] Failed listing active rooms:', error.message);
  } finally {
    autoSyncRunning = false;
    if (!autoSyncStopped) {
      autoSyncTimer = setTimeout(runActiveDuelSyncPass, AUTO_SYNC_INTERVAL_MS);
    }
  }
};

export const startActiveDuelSyncLoop = () => {
  if (!autoSyncStopped) return;
  autoSyncStopped = false;
  autoSyncTimer = setTimeout(runActiveDuelSyncPass, AUTO_SYNC_INTERVAL_MS);
  console.log('[AutoSync] Active duel Codeforces sync loop started.');
};

export const stopActiveDuelSyncLoop = () => {
  autoSyncStopped = true;
  if (autoSyncTimer) {
    clearTimeout(autoSyncTimer);
    autoSyncTimer = null;
  }
};

export const syncCodeforcesSubmissionsForProblem = ({
  roomCode,
  user,
  problemId,
  count = DEFAULT_SUBMISSION_FETCH_COUNT,
}) =>
  withRoomSyncLock(roomCode, async () => {
    const room = await DuelRoom.findOne({
      roomCode: roomCode.toUpperCase(),
    });

  if (!room) {
    throw new AppError('Duel room not found', 404);
  }

  const wasActive = room.status === ROOM_STATUSES.ACTIVE;
  await finalizeExpiredDuelRoom(room);

  if (room.status !== ROOM_STATUSES.ACTIVE) {
    if (wasActive && room.status === ROOM_STATUSES.COMPLETED) {
      await populateRoomDetails(room);
      return {
        room,
        problem: null,
        submissions: [],
        latestAcceptedSubmission: null,
        result: {
          accepted: false,
          acceptedAt: null,
          pointsAwarded: 0,
          penaltyApplied: 0,
          roomCompleted: true,
          alreadySolved: false,
          locked: true,
          winnerUserId: null,
        },
      };
    }

    throw new AppError('Room is not active', 400);
  }

  const participant = getParticipant(room, user._id);

  if (!participant) {
    throw new AppError(
      'You are not a participant in this room',
      403,
    );
  }

  const roomProblem = room.problems.find(
    (item) => item.problem.toString() === problemId.toString(),
  );

  if (!roomProblem) {
    throw new AppError(
      'Problem is not part of this room',
      400,
    );
  }

  if (roomProblem.order !== room.currentProblemOrder) {
    throw new AppError('That problem is not currently unlocked', 400);
  }

  const problem = await Problem.findById(roomProblem.problem);

  if (!problem) {
    throw new AppError('Problem not found', 404);
  }

  const existingWinner = await getProblemWinner({
    room,
    problem,
  });

  if (existingWinner) {
    const relevantSubmissions =
      await getRelevantCodeforcesSubmissions({
        handle: participant.codeforcesHandle,
        problem,
        room,
        count,
      });

    const syncedSubmissions = await syncParticipantSubmissions({
      room,
      userId: user._id,
      codeforcesHandle: participant.codeforcesHandle,
      problem,
      relevantSubmissions,
    });

    await populateRoomDetails(room);

    return {
      room,
      problem,
      submissions: syncedSubmissions.map(
        (item) => item.submission,
      ),
      latestAcceptedSubmission: relevantSubmissions.find(
        (submission) =>
          submission.verdict === 'OK' &&
          submission.id === existingWinner.codeforcesSubmissionId,
      ) || null,
      result: {
        accepted: true,
        acceptedAt: existingWinner.submittedAt,
        pointsAwarded: 0,
        penaltyApplied: 0,
        roomCompleted: room.status === ROOM_STATUSES.COMPLETED,
        alreadySolved: true,
        locked: true,
        winnerUserId: existingWinner.user,
      },
    };
  }

  const targetParticipants =
    room.mode !== GAME_MODES.BATTLE_ROYALE &&
    room.mode !== GAME_MODES.CODE_GAUNTLET
      ? [
          participant,
          ...room.participants.filter(
            (otherParticipant) =>
              otherParticipant.user.toString() !== user._id.toString(),
          ),
        ]
      : [participant];

  const syncedSubmissions = await syncParticipantsSubmissionsForProblem({
    room,
    problem,
    participants: targetParticipants,
    count,
  });

  const scoringResult = await applySubmissionScoring({
    room,
    problem,
    roomProblem,
    syncedSubmissions,
  });

  const acceptedCodeforcesSubmission =
    await getProblemWinner({
      room,
      problem,
    });

  await populateRoomDetails(room);

  return {
    room,
    problem,
    submissions: syncedSubmissions.map(
      (item) => item.submission,
    ),
    latestAcceptedSubmission:
      acceptedCodeforcesSubmission,
    result: {
      accepted: scoringResult.accepted,
      acceptedAt:
        acceptedCodeforcesSubmission?.submittedAt || null,
      pointsAwarded: scoringResult.pointsAwarded,
      penaltyApplied: scoringResult.penaltyApplied,
      roomCompleted:
        room.status === ROOM_STATUSES.COMPLETED,
      alreadySolved: false,
      locked: scoringResult.locked,
      winnerUserId: scoringResult.winnerUserId,
    },
  };
  });
