/**
 * Typed errors for packages/core. Every error carries a stable machine-readable
 * `code` so callers (gateway, workers, Telegram layer) can branch without
 * string-matching messages.
 */

export const CORE_ERROR_CODES = [
  'bind_type',
  'schema_drift',
  'task_not_found',
  'illegal_transition',
  'transition_conflict',
  'memory_not_found',
  'canonical_json',
  'not_supported',
] as const;
export type CoreErrorCode = (typeof CORE_ERROR_CODES)[number];

export class CoreError extends Error {
  readonly code: CoreErrorCode;

  constructor(code: CoreErrorCode, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

export class BindTypeError extends CoreError {
  constructor(message: string) {
    super('bind_type', message);
  }
}

export class SchemaDriftError extends CoreError {
  readonly version: string;
  readonly expectedChecksum: string;
  readonly actualChecksum: string;

  constructor(version: string, expectedChecksum: string, actualChecksum: string) {
    super(
      'schema_drift',
      `migration ${version} was applied with checksum ${expectedChecksum} but schema.sql now hashes to ${actualChecksum}; write a new migration instead of editing an applied one`,
    );
    this.version = version;
    this.expectedChecksum = expectedChecksum;
    this.actualChecksum = actualChecksum;
  }
}

export class TaskNotFoundError extends CoreError {
  readonly taskId: string;

  constructor(taskId: string) {
    super('task_not_found', `task ${taskId} does not exist`);
    this.taskId = taskId;
  }
}

/** Raised when a caller proposes a transition the frozen table forbids. */
export class IllegalTransitionError extends CoreError {
  readonly from: string;
  readonly to: string;

  constructor(from: string, to: string) {
    super(
      'illegal_transition',
      `illegal task transition "${from}" -> "${to}": not present in LEGAL_TRANSITIONS`,
    );
    this.from = from;
    this.to = to;
  }
}

/** Raised when the conditional UPDATE matched no row: another writer won. */
export class TransitionConflictError extends CoreError {
  readonly taskId: string;
  readonly expectedFrom: string;
  readonly actualState: string | null;

  constructor(taskId: string, expectedFrom: string, actualState: string | null) {
    super(
      'transition_conflict',
      `concurrent update on task ${taskId}: expected state "${expectedFrom}" but row is now "${actualState ?? 'missing'}"`,
    );
    this.taskId = taskId;
    this.expectedFrom = expectedFrom;
    this.actualState = actualState;
  }
}

export class MemoryNotFoundError extends CoreError {
  readonly recordId: string;

  constructor(recordId: string) {
    super('memory_not_found', `memory record ${recordId} does not exist`);
    this.recordId = recordId;
  }
}

export class CanonicalJsonError extends CoreError {
  constructor(message: string) {
    super('canonical_json', message);
  }
}

export class NotSupportedError extends CoreError {
  constructor(message: string) {
    super('not_supported', message);
  }
}
