import { db } from '../db';
import { ProblemRecord, ProblemResult, SessionConfig, SessionRecord, SessionType } from '../types';

const SESSION_LENGTHS: Partial<Record<SessionType, number>> = {
    sprint: 5,
    standard: 10
};

const getSessionType = (problemCount: number): SessionType => {
    if (problemCount === SESSION_LENGTHS.sprint) return 'sprint';
    if (problemCount === SESSION_LENGTHS.standard) return 'standard';
    return 'endurance';
};

const getTargetLength = (sessionType: SessionType): number | null =>
    SESSION_LENGTHS[sessionType] ?? null;

export const createSessionRecord = (
    config: SessionConfig,
    results: ProblemResult[],
    startedAt: number,
    endedAt: number
): SessionRecord | null => {
    if (results.length === 0) return null;

    const sessionType = getSessionType(config.problemCount);
    const targetLength = config.problemCount === 0 ? null : config.problemCount;
    const totalTime = results.reduce((sum, result) => sum + result.timeTakenMs, 0);

    return {
        startedAt,
        endedAt,
        length: results.length,
        mode: config.mode,
        sessionType,
        correctCount: results.filter(result => result.isCorrect).length,
        avgTimeMs: totalTime / results.length,
        completed: targetLength === null || results.length >= targetLength,
        targetLength,
        personalBestEligible: config.personalBestEligible !== false
    };
};

export const saveSessionResults = async (
    config: SessionConfig,
    results: ProblemResult[],
    startedAt: number,
    endedAt: number
): Promise<SessionRecord | null> => {
    const session = createSessionRecord(config, results, startedAt, endedAt);
    return session ? saveSession(session) : null;
};

/**
 * Updates the statistical record for a specific problem after an attempt.
 * Handles EMA calculation, streak updates, and recent history.
 */
export const updateProblemStats = async (
  key: string,
  factorA: number,
  factorB: number,
  isCorrect: boolean,
  timeMs: number,
  userAnswer: number | null
) => {
  await db.transaction('rw', db.problems, async () => {
    const existing = await db.problems.get(key);
    const now = Date.now();
    const alpha = 0.25; // EMA alpha

    const attempt = {
      ts: now,
      correct: isCorrect,
      timeMs,
      userAnswer
    };

    if (existing) {
      const { stats, recent } = existing;
      
      // Update stats
      stats.seen += 1;
      stats.wrong += isCorrect ? 0 : 1;
      stats.streakCorrect = isCorrect ? stats.streakCorrect + 1 : 0;
      stats.lastSeenAt = now;
      if (!isCorrect) stats.lastWrongAt = now;
      
      // Update EMA
      stats.emaTimeMs = stats.emaTimeMs === 0 
        ? timeMs 
        : (alpha * timeMs) + ((1 - alpha) * stats.emaTimeMs);

      // Update recent (keep last 5)
      const newRecent = [attempt, ...recent].slice(0, 5);

      await db.problems.put({
        ...existing,
        recent: newRecent,
        stats,
        updatedAt: now
      });
    } else {
      // Create new record
      const newRecord: ProblemRecord = {
        key,
        a: factorA,
        b: factorB,
        recent: [attempt],
        stats: {
          seen: 1,
          wrong: isCorrect ? 0 : 1,
          streakCorrect: isCorrect ? 1 : 0,
          lastSeenAt: now,
          lastWrongAt: isCorrect ? null : now,
          emaTimeMs: timeMs
        },
        updatedAt: now
      };
      await db.problems.add(newRecord);
    }
  });
};

/**
 * Saves a completed session to the history.
 */
export const saveSession = async (session: SessionRecord): Promise<SessionRecord> => {
    try {
        const id = await db.sessions.add(session);
        return { ...session, id };
    } catch (e) {
        console.error("Failed to save session", e);
        throw e;
    }
};

/**
 * Comparison result for a session against personal bests
 */
export interface RecordComparison {
    isNewRecord: boolean;
    eligible: boolean;
    hasPreviousRecord: boolean;
    previousBestTimeMs?: number; // For Sprint/Standard
    previousBestCount?: number; // For Endurance
    previousBestAvgPace?: number; // For Endurance
}

const ineligibleComparison = (): RecordComparison => ({
    isNewRecord: false,
    eligible: false,
    hasPreviousRecord: false
});

const compareEnduranceRecord = (
    current: SessionRecord,
    previous: SessionRecord[]
): RecordComparison => {
    if (previous.length === 0) {
        return { isNewRecord: true, eligible: true, hasPreviousRecord: false };
    }

    const best = previous.reduce((leader, session) => {
        if (session.length > leader.length) return session;
        if (session.length === leader.length && session.avgTimeMs < leader.avgTimeMs) return session;
        return leader;
    });

    const isNewRecord = current.length > best.length ||
        (current.length === best.length && current.avgTimeMs < best.avgTimeMs);

    return {
        isNewRecord,
        eligible: true,
        hasPreviousRecord: true,
        previousBestCount: best.length,
        previousBestAvgPace: best.avgTimeMs
    };
};

const compareFixedLengthRecord = (
    current: SessionRecord,
    previous: SessionRecord[]
): RecordComparison => {
    const targetLength = getTargetLength(current.sessionType);
    if (targetLength === null || current.length !== targetLength) return ineligibleComparison();

    const previousTimes = previous
        .filter(session =>
            session.length === targetLength &&
            (session.completed ?? session.length === targetLength)
        )
        .map(session => session.avgTimeMs * session.length);

    if (previousTimes.length === 0) {
        return { isNewRecord: true, eligible: true, hasPreviousRecord: false };
    }

    const previousBestTimeMs = Math.min(...previousTimes);
    return {
        isNewRecord: current.avgTimeMs * current.length < previousBestTimeMs,
        eligible: true,
        hasPreviousRecord: true,
        previousBestTimeMs
    };
};

/**
 * Checks if the current session is a new record.
 */
export const checkPersonalBest = async (current: SessionRecord): Promise<RecordComparison> => {
    if (current.personalBestEligible !== true || !current.completed) {
        return ineligibleComparison();
    }
    if (current.id === undefined) {
        throw new Error('Personal-best checks require a saved session ID');
    }
    // 1. Fetch all previous sessions of this type
    const history = await db.sessions
        .where('sessionType')
        .equals(current.sessionType)
        .toArray();

    // The saved ID is the authoritative way to remove the current run.
    const others = history.filter(s =>
        s.id !== current.id && s.personalBestEligible !== false
    );

    return current.sessionType === 'endurance'
        ? compareEnduranceRecord(current, others)
        : compareFixedLengthRecord(current, others);
};
