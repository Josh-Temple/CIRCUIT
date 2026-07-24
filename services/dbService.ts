import { db } from '../db';
import { ProblemRecord, ProblemResult, SessionConfig, SessionRecord, SessionType } from '../types';

export const createSessionRecord = (
    config: SessionConfig,
    results: ProblemResult[],
    startedAt: number,
    endedAt: number
): SessionRecord | null => {
    if (results.length === 0) return null;

    const sessionType: SessionType = config.problemCount === 5
        ? 'sprint'
        : config.problemCount === 10 ? 'standard' : 'endurance';
    const totalTime = results.reduce((sum, result) => sum + result.timeTakenMs, 0);

    return {
        startedAt,
        endedAt,
        length: results.length,
        mode: config.mode,
        sessionType,
        correctCount: results.filter(result => result.isCorrect).length,
        avgTimeMs: totalTime / results.length,
        completed: config.problemCount === 0 || results.length >= config.problemCount,
        targetLength: config.problemCount === 0 ? null : config.problemCount,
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

/**
 * Checks if the current session is a new record.
 */
export const checkPersonalBest = async (current: SessionRecord): Promise<RecordComparison> => {
    if (current.personalBestEligible !== true || !current.completed) {
        return { isNewRecord: false, eligible: false, hasPreviousRecord: false };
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

    if (current.sessionType === 'endurance') {
        // Endurance Record Logic:
        // 1. Most Distance (length)
        // 2. If Distance equal, Best Pace (avgTimeMs lowest)
        
        let bestDistance = 0;
        let bestPaceForDistance = Infinity;

        others.forEach(s => {
            if (s.length > bestDistance) {
                bestDistance = s.length;
                bestPaceForDistance = s.avgTimeMs;
            } else if (s.length === bestDistance) {
                if (s.avgTimeMs < bestPaceForDistance) {
                    bestPaceForDistance = s.avgTimeMs;
                }
            }
        });

        if (others.length === 0) {
            return { isNewRecord: true, eligible: true, hasPreviousRecord: false };
        }

        const isDistanceRecord = current.length > bestDistance;
        const isPaceRecord = current.length === bestDistance && current.avgTimeMs < bestPaceForDistance;

        return {
            isNewRecord: isDistanceRecord || isPaceRecord,
            eligible: true,
            hasPreviousRecord: true,
            previousBestCount: bestDistance,
            previousBestAvgPace: bestPaceForDistance === Infinity ? undefined : bestPaceForDistance
        };

    } else {
        // Sprint (5) or Standard (10) Record Logic:
        // Best "Lap Time". Lap Time = avgTimeMs * length (or just total time if we stored it, but we can derive).
        // Note: Use avgTimeMs * length to be consistent.
        // Also, we only count completed runs. A run is completed if length matches the type's target.
        // Sprint = 5, Standard = 10.
        
        const targetLen = current.sessionType === 'sprint' ? 5 : 10;
        
        // If current run wasn't a full completion, it's not a record
        if (current.length !== targetLen) {
            return { isNewRecord: false, eligible: false, hasPreviousRecord: false };
        }

        const validOthers = others.filter(s =>
            s.length === targetLen && (s.completed ?? s.length === targetLen)
        );
        
        if (validOthers.length === 0) {
            return { isNewRecord: true, eligible: true, hasPreviousRecord: false };
        }

        // Find fastest previous total time
        let bestTotalTime = Infinity;
        validOthers.forEach(s => {
            const total = s.avgTimeMs * s.length;
            if (total < bestTotalTime) bestTotalTime = total;
        });

        const currentTotalTime = current.avgTimeMs * current.length;

        return {
            isNewRecord: currentTotalTime < bestTotalTime,
            eligible: true,
            hasPreviousRecord: true,
            previousBestTimeMs: bestTotalTime
        };
    }
};
