import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemResult, SessionConfig, SessionRecord } from '../types';

const { sessions, add } = vi.hoisted(() => {
 const stored: SessionRecord[] = [];
 const addSession = vi.fn(async (session: SessionRecord) => {
  const id = stored.length + 1;
  stored.push({ ...session, id });
  return id;
 });
 return { sessions: stored, add: addSession };
});

vi.mock('../db', () => ({
  db: {
    sessions: {
      add,
      where: () => ({ equals: () => ({ toArray: async () => [...sessions] }) })
    },
    problems: {}
  }
}));

import {
  checkPersonalBest,
  createSessionRecord,
  saveSession,
  saveSessionResults
} from './dbService';

const result = (timeTakenMs = 1000): ProblemResult => ({
  id: '12x12', factorA: 12, factorB: 12, solution: 144,
  userAnswer: 144, isCorrect: true, timeTakenMs
});

const config = (problemCount: number): SessionConfig => ({ problemCount, mode: 'practice' });

const record = (
  sessionType: SessionRecord['sessionType'],
  length: number,
  avgTimeMs: number,
  completed = true,
  personalBestEligible = true
): SessionRecord => ({
  startedAt: 1, endedAt: 2, mode: 'practice', sessionType, length,
  correctCount: length, avgTimeMs, completed,
  targetLength: sessionType === 'endurance' ? null : sessionType === 'sprint' ? 5 : 10,
  personalBestEligible
});

beforeEach(() => {
  sessions.length = 0;
  add.mockClear();
});

describe('personal bests', () => {
  it.each([['sprint', 5], ['standard', 10]] as Array<['sprint', 5] | ['standard', 10]>)(
    'marks the first completed %s as a record', async (type, length) => {
      const current = await saveSession(record(type, length, 1000));
      expect((await checkPersonalBest(current)).isNewRecord).toBe(true);
    }
  );

  it('marks a faster completed run as a record', async () => {
    await saveSession(record('sprint', 5, 2000));
    const current = await saveSession(record('sprint', 5, 1000));
    expect((await checkPersonalBest(current)).isNewRecord).toBe(true);
  });

  it('does not mark a slower completed run as a record', async () => {
    await saveSession(record('standard', 10, 1000));
    const current = await saveSession(record('standard', 10, 2000));
    expect((await checkPersonalBest(current)).isNewRecord).toBe(false);
  });

  it('excludes the current saved session by ID', async () => {
    const current = await saveSession(record('sprint', 5, 1000));
    expect((await checkPersonalBest(current)).isNewRecord).toBe(true);
  });

  it('never awards a PB to an ineligible current session', async () => {
    const current = await saveSession(record('sprint', 5, 100, true, false));
    expect(await checkPersonalBest(current)).toEqual({
      isNewRecord: false, eligible: false, hasPreviousRecord: false
    });
  });

  it('excludes ineligible historical sessions from comparison', async () => {
    await saveSession(record('sprint', 5, 100, true, false));
    const current = await saveSession(record('sprint', 5, 1000));
    expect(await checkPersonalBest(current)).toMatchObject({
      isNewRecord: true, eligible: true, hasPreviousRecord: false
    });
  });

  it.each([['sprint', 3], ['standard', 5]] as Array<['sprint', 3] | ['standard', 5]>)(
    'excludes incomplete %s runs', async (type, length) => {
      const current = await saveSession(record(type, length, 500, false));
      expect((await checkPersonalBest(current)).isNewRecord).toBe(false);
    }
  );

  it('ranks endurance by distance, then average pace', async () => {
    await saveSession(record('endurance', 10, 1000));
    const farther = await saveSession(record('endurance', 11, 5000));
    expect((await checkPersonalBest(farther)).isNewRecord).toBe(true);
    const slowerSameDistance = await saveSession(record('endurance', 11, 6000));
    expect((await checkPersonalBest(slowerSameDistance)).isNewRecord).toBe(false);
    const fasterSameDistance = await saveSession(record('endurance', 11, 4000));
    expect((await checkPersonalBest(fasterSameDistance)).isNewRecord).toBe(true);
  });
});

describe('session completion', () => {
  it('retains standard when stopped after five answers', () => {
    expect(createSessionRecord(config(10), Array(5).fill(result()), 1, 2)).toMatchObject({
      sessionType: 'standard', completed: false, targetLength: 10
    });
  });

  it('retains endurance when stopped after ten answers', () => {
    expect(createSessionRecord(config(0), Array(10).fill(result()), 1, 2)).toMatchObject({
      sessionType: 'endurance', completed: true, targetLength: null
    });
  });

  it('marks a five-answer sprint complete', () => {
    expect(createSessionRecord(config(5), Array(5).fill(result()), 1, 2)?.completed).toBe(true);
  });

  it('marks an early standard incomplete', () => {
    expect(createSessionRecord(config(10), Array(4).fill(result()), 1, 2)?.completed).toBe(false);
  });

  it('retains the configured target for a custom finite session', () => {
    expect(createSessionRecord(config(7), Array(3).fill(result()), 1, 2)).toMatchObject({
      sessionType: 'endurance', completed: false, targetLength: 7
    });
  });

  it('does not save or produce a result-screen payload for zero answers', async () => {
    expect(await saveSessionResults(config(10), [], 1, 2)).toBeNull();
    expect(add).not.toHaveBeenCalled();
  });
});

describe('immediate review sessions', () => {
  it.each([[3, 'endurance'], [5, 'sprint'], [10, 'standard']] as const)(
    'marks a %i-question review (%s) as PB-ineligible',
    (problemCount, sessionType) => {
      const review: SessionConfig = {
        problemCount,
        mode: 'review',
        forcedProblemIds: Array(problemCount).fill('12x12'),
        personalBestEligible: false
      };
      expect(createSessionRecord(review, Array(problemCount).fill(result()), 1, 2)).toMatchObject({
        sessionType,
        personalBestEligible: false
      });
    }
  );

  it('does not include immediate review in endurance distance records', async () => {
    await saveSession(record('endurance', 50, 100, true, false));
    const normal = await saveSession(record('endurance', 10, 1000));
    expect(await checkPersonalBest(normal)).toMatchObject({
      isNewRecord: true, hasPreviousRecord: false
    });
  });

  it('still saves immediate review history', async () => {
    const review = { ...config(3), mode: 'review' as const, personalBestEligible: false };
    const saved = await saveSessionResults(review, Array(3).fill(result()), 1, 2);
    expect(saved).toMatchObject({ id: 1, personalBestEligible: false });
    expect(sessions).toHaveLength(1);
  });
});
