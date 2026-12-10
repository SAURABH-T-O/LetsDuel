import { Problem } from '../models/Problem.js';
import { AppError } from '../utils/AppError.js';
import { getCodeforcesUserSubmissions } from './codeforcesService.js';

const problemKey = (problem) => `${problem.contestId}:${String(problem.index).toUpperCase()}`;

const shuffle = (items) => {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const randomIndex = Math.floor(Math.random() * (index + 1));
    [result[index], result[randomIndex]] = [result[randomIndex], result[index]];
  }
  return result;
};

export const selectProblemsForRoom = async ({
  questionCount,
  difficultyMin,
  difficultyMax,
  tags = [],
  onlyUnsolved = true,
  participants = [],
}) => {
  const solvedKeys = new Set();

  if (onlyUnsolved) {
    for (const participant of participants) {
      const submissions = await getCodeforcesUserSubmissions({
        handle: participant.codeforcesHandle,
        from: 1,
        count: 1000,
      });

      for (const submission of submissions) {
        if (submission.verdict === 'OK' && submission.problem?.contestId && submission.problem?.index) {
          solvedKeys.add(problemKey(submission.problem));
        }
      }
    }
  }

  const normalizedTags = (tags || [])
    .map((tag) => String(tag).trim().toLowerCase())
    .filter((tag) => tag && tag !== 'all');

  const query = {
    isActive: true,
    rating: { $gte: difficultyMin, $lte: difficultyMax },
  };

  if (normalizedTags.length > 0) {
    query.tags = { $in: normalizedTags };
  }

  const candidates = await Problem.find(query).lean();

  const problems = shuffle(candidates.filter((problem) => !solvedKeys.has(problemKey(problem))));

  if (problems.length < questionCount) {
    throw new AppError(
      'Not enough problems available for the selected settings',
      400,
    );
  }

  const selectedProblems = problems
    .slice(0, questionCount)
    .sort((a, b) => a.rating - b.rating);

  return selectedProblems.map((problem, index) => ({
    problem: problem._id,
    order: index + 1,
    points: (index + 1) * 50,
    rating: problem.rating,
  }));
};

export const importCodeforcesProblems = async (problems) => {
  const operations = problems
    .filter(
      (problem) =>
        problem.contestId &&
        problem.index &&
        problem.name &&
        problem.rating,
    )
    .map((problem) => ({
      updateOne: {
        filter: {
          source: 'codeforces',
          contestId: problem.contestId,
          index: problem.index,
        },
        update: {
          $set: {
            source: 'codeforces',
            contestId: problem.contestId,
            index: problem.index,
            name: problem.name,
            type: problem.type || 'PROGRAMMING',
            rating: problem.rating,
            tags: problem.tags || [],
            url: `https://codeforces.com/problemset/problem/${problem.contestId}/${problem.index}`,
            isActive: true,
            importedAt: new Date(),
          },
        },
        upsert: true,
      },
    }));

  if (operations.length === 0) {
    return { imported: 0 };
  }

  const result = await Problem.bulkWrite(operations);

  return {
    imported: result.upsertedCount + result.modifiedCount,
  };
};
