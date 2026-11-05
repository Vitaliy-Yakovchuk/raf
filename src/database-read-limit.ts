import type { DatabaseSync } from 'node:sqlite';

export interface DatabaseReadQuery {
  readonly queryId: string;
  readonly callsite: string;
  readonly rowsReadLimit?: number;
  readonly justification?: string;
}

export interface DatabaseReadExecution {
  readonly queryId: string;
  readonly callsite: string;
  readonly rowsRead: number;
  readonly limit: number;
  readonly metric: 'SQLITE_SCANSTAT_NVISIT';
}

export interface DatabaseReadLimitError extends Error {
  readonly code: 'DB_ROWS_READ_LIMIT_EXCEEDED';
  readonly queryId: string;
  readonly callsite: string;
  readonly rowsRead: number;
  readonly limit: number;
}

export function assertRowsRead(query: DatabaseReadQuery, actual: number): void {
  throw new Error('NotImplemented');
}

export function guardDatabase(database: DatabaseSync): DatabaseSync {
  throw new Error('NotImplemented');
}

export function withDatabaseReadQuery<T>(database: DatabaseSync, query: DatabaseReadQuery, action: () => T): T {
  throw new Error('NotImplemented');
}

export function observeDatabaseReads<T>(action: () => T, observer: (execution: DatabaseReadExecution) => void): T {
  throw new Error('NotImplemented');
}
