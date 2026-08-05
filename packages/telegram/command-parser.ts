/**
 * Deterministic Telegram command parser for the full Phase 1 command surface.
 * Owner: Team E (E5). Zero dependencies. Pure functions only.
 *
 * The parser NEVER executes, resolves, or interpolates an argument. It returns a
 * discriminated union; the caller decides what to do with it.
 */

import { isWellFormedApprovalToken } from '../core/approval-service.ts';
import { containsPathTraversal, stripControlCharacters } from './formatter.ts';

export const SIMPLE_COMMANDS = [
  'start',
  'help',
  'status',
  'agents',
  'tasks',
  'cost',
  'health',
  'backups',
  'updates',
  'emergency-stop',
  'resume',
] as const;
export type SimpleCommand = (typeof SIMPLE_COMMANDS)[number];

export const GOAL_COMMANDS = ['research', 'content', 'code', 'email', 'automate'] as const;
export type GoalCommand = (typeof GOAL_COMMANDS)[number];

export const ID_COMMANDS = ['task', 'approve', 'cancel'] as const;
export type IdCommand = (typeof ID_COMMANDS)[number];

export const REJECT_COMMAND = 'reject';

export const ALL_COMMANDS: readonly string[] = Object.freeze([
  ...SIMPLE_COMMANDS,
  ...GOAL_COMMANDS,
  ...ID_COMMANDS,
  REJECT_COMMAND,
]);

/**
 * BotFather only accepts [a-z0-9_] in command names, so `/emergency_stop` is the
 * registerable form while the directive spells it `/emergency-stop`.
 * Both are accepted and normalize to `emergency-stop`.
 */
const COMMAND_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  emergency_stop: 'emergency-stop',
  emergencystop: 'emergency-stop',
  stop: 'emergency-stop',
});

export const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/;
export const MAX_GOAL_CHARS = 3_500;
export const MAX_REASON_CHARS = 500;

export const PARSE_ERROR_CODES = [
  'empty',
  'not_a_command',
  'unknown_command',
  'wrong_bot',
  'missing_argument',
  'malformed_id',
  'argument_too_long',
] as const;
export type ParseErrorCode = (typeof PARSE_ERROR_CODES)[number];

export type ParsedCommand =
  | {
      readonly ok: true;
      readonly kind: 'simple';
      readonly command: SimpleCommand;
      readonly text: string;
    }
  | {
      readonly ok: true;
      readonly kind: 'goal';
      readonly command: GoalCommand;
      readonly goal: string;
      readonly text: string;
    }
  | {
      readonly ok: true;
      readonly kind: 'id';
      readonly command: IdCommand;
      readonly taskId: string;
      /**
       * The one-time approval token, for `/approve <task-id> <token>` only.
       * Always null for `/task` and `/cancel`, which are not approval decisions.
       * Null also means "the operator typed no usable token" — the dispatcher
       * refuses that; the parser never guesses one.
       */
      readonly token: string | null;
      readonly text: string;
    }
  | {
      readonly ok: true;
      readonly kind: 'reject';
      readonly command: 'reject';
      readonly taskId: string;
      /** As above, for `/reject <task-id> <token> <reason>`. */
      readonly token: string | null;
      readonly reason: string;
      readonly text: string;
    };

export interface ParseFailure {
  readonly ok: false;
  readonly kind: 'error';
  readonly code: ParseErrorCode;
  /** Normalized command name when one was recognizable, else null. */
  readonly command: string | null;
  /** Which argument is at fault, when applicable. */
  readonly argument: string | null;
  /** Operator-safe message. Never echoes internal state. */
  readonly message: string;
}

export type ParseResult = ParsedCommand | ParseFailure;

export interface ParseOptions {
  /** When set, `/cmd@other_bot` is rejected instead of silently accepted. */
  readonly botUsername?: string;
}

/** Collapses every whitespace run to a single space and trims. */
export function normalizeWhitespace(input: string): string {
  return input.replace(/\s+/gu, ' ').trim();
}

function fail(
  code: ParseErrorCode,
  message: string,
  command: string | null = null,
  argument: string | null = null,
): ParseFailure {
  return Object.freeze({ ok: false, kind: 'error', code, command, argument, message });
}

export function isValidTaskId(candidate: string): boolean {
  if (!TASK_ID_PATTERN.test(candidate)) return false;
  return !containsPathTraversal(candidate);
}

export const APPROVE_USAGE = '/approve <task-id> <token>';
export const REJECT_USAGE = '/reject <task-id> <token> <reason>';

/** Usage line per id-taking command, so the parser and `/help` cannot disagree. */
const ID_USAGE: Readonly<Record<string, string>> = Object.freeze({
  task: '/task <task-id>',
  approve: APPROVE_USAGE,
  cancel: '/cancel <task-id>',
});

/**
 * Reads the argument at `index` as a one-time approval token, using CORE's
 * definition of the shape rather than a pattern of our own — D-0008 changed that
 * shape once already, and a local copy is what silently goes stale.
 *
 * Shape-based rather than position-based on purpose: it keeps
 * `/reject <task-id> <reason>` parsing as a reason (the dispatcher then refuses
 * it for having no token) instead of swallowing the first word of the reason and
 * calling it a malformed token.
 *
 * Never guesses: anything that is not exactly a token is `null`, and null is
 * refused downstream. The parser applies no decision either way.
 */
function approvalTokenAt(parts: readonly string[], index: number): string | null {
  const candidate = parts[index];
  if (candidate === undefined) return null;
  return isWellFormedApprovalToken(candidate) ? candidate : null;
}

interface HeadParse {
  readonly name: string;
  readonly bot: string | null;
}

function splitHead(head: string): HeadParse | null {
  const withoutSlash = head.slice(1);
  if (withoutSlash.length === 0) return null;
  const at = withoutSlash.indexOf('@');
  if (at === -1) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(withoutSlash)) return null;
    return { name: withoutSlash.toLowerCase(), bot: null };
  }
  const name = withoutSlash.slice(0, at);
  const bot = withoutSlash.slice(at + 1);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) return null;
  if (!/^[A-Za-z0-9_]{1,64}$/.test(bot)) return null;
  return { name: name.toLowerCase(), bot };
}

function canonicalName(name: string): string {
  const alias = COMMAND_ALIASES[name];
  return alias === undefined ? name : alias;
}

/**
 * Parses one operator message.
 * Free text that is not a slash command returns `not_a_command` so the caller
 * can hand it to the natural-language router instead.
 */
export function parseCommand(input: unknown, options: ParseOptions = {}): ParseResult {
  if (typeof input !== 'string') {
    return fail('empty', 'No message text.');
  }
  const cleaned = normalizeWhitespace(stripControlCharacters(input));
  if (cleaned.length === 0) return fail('empty', 'No message text.');
  if (!cleaned.startsWith('/')) {
    return fail('not_a_command', 'Not a command.');
  }

  const spaceAt = cleaned.indexOf(' ');
  const head = spaceAt === -1 ? cleaned : cleaned.slice(0, spaceAt);
  const rest = spaceAt === -1 ? '' : cleaned.slice(spaceAt + 1).trim();

  const parsedHead = splitHead(head);
  if (parsedHead === null) {
    return fail('unknown_command', 'Unrecognized command.');
  }
  if (
    options.botUsername !== undefined &&
    parsedHead.bot !== null &&
    parsedHead.bot.toLowerCase() !== options.botUsername.toLowerCase()
  ) {
    return fail('wrong_bot', 'Command addressed to a different bot.', parsedHead.name);
  }

  const name = canonicalName(parsedHead.name);

  if ((SIMPLE_COMMANDS as readonly string[]).includes(name)) {
    return Object.freeze({
      ok: true,
      kind: 'simple',
      command: name as SimpleCommand,
      text: cleaned,
    });
  }

  if ((GOAL_COMMANDS as readonly string[]).includes(name)) {
    if (rest.length === 0) {
      return fail('missing_argument', `Usage: /${name} <goal>`, name, 'goal');
    }
    if (rest.length > MAX_GOAL_CHARS) {
      return fail('argument_too_long', `Goal exceeds ${MAX_GOAL_CHARS} characters.`, name, 'goal');
    }
    return Object.freeze({
      ok: true,
      kind: 'goal',
      command: name as GoalCommand,
      goal: rest,
      text: cleaned,
    });
  }

  if ((ID_COMMANDS as readonly string[]).includes(name)) {
    if (rest.length === 0) {
      return fail(
        'missing_argument',
        `Usage: ${ID_USAGE[name] ?? `/${name} <task-id>`}`,
        name,
        'task-id',
      );
    }
    const parts = rest.split(' ');
    const taskId = parts[0] ?? '';
    if (!isValidTaskId(taskId)) {
      return fail('malformed_id', 'Task id is not a valid identifier.', name, 'task-id');
    }
    return Object.freeze({
      ok: true,
      kind: 'id',
      command: name as IdCommand,
      taskId,
      token: name === 'approve' ? approvalTokenAt(parts, 1) : null,
      text: cleaned,
    });
  }

  if (name === REJECT_COMMAND) {
    if (rest.length === 0) {
      return fail('missing_argument', `Usage: ${REJECT_USAGE}`, name, 'task-id');
    }
    const parts = rest.split(' ');
    const taskId = parts[0] ?? '';
    if (!isValidTaskId(taskId)) {
      return fail('malformed_id', 'Task id is not a valid identifier.', name, 'task-id');
    }
    const token = approvalTokenAt(parts, 1);
    const reason = parts
      .slice(token === null ? 1 : 2)
      .join(' ')
      .trim();
    if (reason.length === 0) {
      return fail('missing_argument', `Usage: ${REJECT_USAGE}`, name, 'reason');
    }
    if (reason.length > MAX_REASON_CHARS) {
      return fail(
        'argument_too_long',
        `Reason exceeds ${MAX_REASON_CHARS} characters.`,
        name,
        'reason',
      );
    }
    return Object.freeze({
      ok: true,
      kind: 'reject',
      command: 'reject',
      taskId,
      token,
      reason,
      text: cleaned,
    });
  }

  return fail('unknown_command', 'Unrecognized command.', name);
}

export interface CommandSpec {
  readonly name: string;
  readonly usage: string;
  readonly summary: string;
  readonly kind: 'simple' | 'goal' | 'id' | 'reject';
}

/** Single source of truth for the operator-facing command matrix. */
export const COMMAND_SPECS: readonly CommandSpec[] = Object.freeze([
  { name: 'start', usage: '/start', summary: 'Register this chat and show the basics.', kind: 'simple' },
  { name: 'help', usage: '/help', summary: 'List every command.', kind: 'simple' },
  { name: 'status', usage: '/status', summary: 'Org status summary.', kind: 'simple' },
  { name: 'agents', usage: '/agents', summary: 'Worker and agent roster with state.', kind: 'simple' },
  { name: 'tasks', usage: '/tasks', summary: 'Recent and active tasks.', kind: 'simple' },
  { name: 'task', usage: '/task <id>', summary: 'Detail for one task.', kind: 'id' },
  { name: 'research', usage: '/research <goal>', summary: 'Queue a research task.', kind: 'goal' },
  { name: 'content', usage: '/content <goal>', summary: 'Queue a content task.', kind: 'goal' },
  { name: 'code', usage: '/code <goal>', summary: 'Queue an engineering task.', kind: 'goal' },
  { name: 'email', usage: '/email <goal>', summary: 'Draft email work (approval gated).', kind: 'goal' },
  { name: 'automate', usage: '/automate <goal>', summary: 'Build automation (approval gated).', kind: 'goal' },
  {
    name: 'approve',
    usage: APPROVE_USAGE,
    summary: 'Approve a pending action. Prefer the button on the approval card.',
    kind: 'id',
  },
  {
    name: 'reject',
    usage: REJECT_USAGE,
    summary: 'Reject with a reason. Prefer the button on the approval card.',
    kind: 'reject',
  },
  { name: 'cancel', usage: '/cancel <task-id>', summary: 'Cancel a task.', kind: 'id' },
  { name: 'cost', usage: '/cost', summary: 'Spend against budget.', kind: 'simple' },
  { name: 'health', usage: '/health', summary: 'Component health checks.', kind: 'simple' },
  { name: 'backups', usage: '/backups', summary: 'Backup and restore-test status.', kind: 'simple' },
  { name: 'updates', usage: '/updates', summary: 'Pending dependency and system updates.', kind: 'simple' },
  { name: 'emergency-stop', usage: '/emergency-stop', summary: 'Halt all execution now.', kind: 'simple' },
  { name: 'resume', usage: '/resume', summary: 'Resume after an emergency stop.', kind: 'simple' },
]);

/** Operator-facing help text. Contains no ids, secrets, or internal hostnames. */
export function renderHelp(): string {
  const lines = COMMAND_SPECS.map((spec) => `${spec.usage} - ${spec.summary}`);
  return ['Commands:', ...lines].join('\n');
}
