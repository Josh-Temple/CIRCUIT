import { describe, expect, it } from 'vitest';
import { SessionRecord } from '../types';
import { getPersonalBestLabel, getSessionResultLabel } from './ResultsScreen';

const standard = (overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  id: 1,
  startedAt: 1,
  endedAt: 2,
  length: 10,
  mode: 'practice',
  sessionType: 'standard',
  correctCount: 10,
  avgTimeMs: 1000,
  completed: true,
  targetLength: 10,
  personalBestEligible: true,
  ...overrides
});

describe('result labels', () => {
  it('does not call an early Standard lap completed', () => {
    const session = standard({ length: 4, completed: false });
    expect(getSessionResultLabel(session, 4)).toBe('Standard Lap Ended Early');
    expect(getSessionResultLabel(session, 4)).not.toContain('Completed');
  });

  it('does not show New PB for an immediate review', () => {
    const session = standard({ mode: 'review', personalBestEligible: false });
    expect(getPersonalBestLabel(session, {
      isNewRecord: false, eligible: false, hasPreviousRecord: false
    })).toBe('Practice Run');
  });

  it('does not temporarily show New PB while checking', () => {
    expect(getPersonalBestLabel(standard(), null)).toBeNull();
  });

  it('distinguishes no comparison record from a new record', () => {
    expect(getPersonalBestLabel(standard(), {
      isNewRecord: true, eligible: true, hasPreviousRecord: false
    })).toBe('No previous PB');
  });
});
