import Dexie, { type Table } from 'dexie';
import { ProblemRecord, SessionRecord } from './types';

// Define the database type shape
export type CommuteMathDB = Dexie & {
  problems: Table<ProblemRecord, string>;
  sessions: Table<SessionRecord, number>;
};

// Initialize Dexie instance directly
const dbInstance = new Dexie('CommuteMathDB') as CommuteMathDB;

// Version 1: Initial
dbInstance.version(1).stores({
  problems: 'key, stats.seen, stats.wrong, updatedAt',
  sessions: '++id, startedAt, mode'
});

// Version 2: Add sessionType index
dbInstance.version(2).stores({
  problems: 'key, stats.seen, stats.wrong, updatedAt',
  sessions: '++id, startedAt, mode, sessionType'
}).upgrade(tx => {
    // Migration not strictly necessary for prototype as we handle missing types gracefully,
    // but good practice to have the block.
    // Existing sessions will have undefined sessionType, which we handle in UI/Logic.
});

// Version 3: Persist completion metadata used by personal-best eligibility.
dbInstance.version(3).stores({
  problems: 'key, stats.seen, stats.wrong, updatedAt',
  sessions: '++id, startedAt, mode, sessionType'
}).upgrade(async tx => {
  await tx.table<SessionRecord>('sessions').toCollection().modify(session => {
    if (!session.sessionType) {
      session.sessionType = session.length === 5
        ? 'sprint'
        : session.length === 10 ? 'standard' : 'endurance';
    }
    const targetLength = session.sessionType === 'sprint'
      ? 5
      : session.sessionType === 'standard' ? 10 : null;
    session.targetLength = targetLength;
    session.completed = targetLength === null || session.length >= targetLength;
  });
});

// Version 4: Make personal-best eligibility explicit. Existing sessions remain
// eligible because older records do not reliably identify immediate reviews.
dbInstance.version(4).stores({
  problems: 'key, stats.seen, stats.wrong, updatedAt',
  sessions: '++id, startedAt, mode, sessionType'
}).upgrade(async tx => {
  await tx.table<SessionRecord>('sessions').toCollection().modify(session => {
    session.personalBestEligible = true;
  });
});

export const db = dbInstance;
