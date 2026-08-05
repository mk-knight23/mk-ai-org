/**
 * Test doubles for the Telegram package. Imported ONLY by *.test.ts files.
 * Owner: Team E. Kept out of the production modules on purpose.
 *
 * These fakes are what make the whole channel testable with no bot token, no
 * public webhook host, and no network.
 */

import type { ApprovalRecord, ApprovalState } from '../contracts/approval.ts';
import type {
  CallbackAnswer,
  EditReplyMarkup,
  OutboundMessage,
  TelegramTransport,
  TransportResult,
} from './transport.ts';
import type { ApprovalLookup } from './approval-card.ts';
import { hashToken, payloadHash } from './approval-card.ts';
import type {
  ControlRequest,
  LogEntry,
  ReportRequest,
  TaskAck,
  TaskService,
  TaskSubmission,
} from './dispatcher.ts';
import { createRefusalGate, createSeenSet } from './auth.ts';
import { createRateLimiter } from './rate-limit.ts';
import type { Clock, RateLimitConfig, RateLimiter } from './rate-limit.ts';
import type { WebhookDeps } from './webhook-server.ts';

export interface ManualClock {
  readonly now: Clock;
  advance(ms: number): void;
}

/**
 * Deterministic clock, same shape as the reliability package's `manualClock`.
 * Declared locally because this package imports nothing from `packages/reliability/`.
 * Every rate-limit test drives time with this; none of them sleep.
 */
export function manualClock(startMs: number = 1_700_000_000_000): ManualClock {
  let current = startMs;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

export interface RecordedCall {
  readonly method: 'sendMessage' | 'answerCallbackQuery' | 'editMessageReplyMarkup';
  readonly payload: OutboundMessage | CallbackAnswer | EditReplyMarkup;
}

export interface FakeTransport {
  readonly transport: TelegramTransport;
  readonly calls: () => readonly RecordedCall[];
  /** Text of every sendMessage call, in order. */
  readonly texts: () => readonly string[];
  readonly reset: () => void;
}

export function createFakeTransport(options: { readonly failAll?: boolean } = {}): FakeTransport {
  const calls: RecordedCall[] = [];
  const result = (method: RecordedCall['method']): TransportResult =>
    options.failAll === true
      ? { ok: false, method, error: 'fake_failure' }
      : { ok: true, method };

  const transport: TelegramTransport = Object.freeze({
    sendMessage: async (message: OutboundMessage) => {
      calls.push({ method: 'sendMessage', payload: message });
      return result('sendMessage');
    },
    answerCallbackQuery: async (answer: CallbackAnswer) => {
      calls.push({ method: 'answerCallbackQuery', payload: answer });
      return result('answerCallbackQuery');
    },
    editMessageReplyMarkup: async (edit: EditReplyMarkup) => {
      calls.push({ method: 'editMessageReplyMarkup', payload: edit });
      return result('editMessageReplyMarkup');
    },
  });

  return Object.freeze({
    transport,
    calls: () => Object.freeze([...calls]),
    texts: () =>
      Object.freeze(
        calls
          .filter((call) => call.method === 'sendMessage')
          .map((call) => (call.payload as OutboundMessage).text),
      ),
    reset: () => {
      calls.length = 0;
    },
  });
}

export interface MutableApprovalStore extends ApprovalLookup {
  readonly put: (record: ApprovalRecord) => void;
  readonly get: (id: string) => ApprovalRecord | undefined;
  readonly setState: (id: string, state: ApprovalState, decidedBy: string | null) => void;
}

export function createInMemoryApprovalStore(): MutableApprovalStore {
  const byId = new Map<string, ApprovalRecord>();
  const idByTokenHash = new Map<string, string>();

  return Object.freeze({
    put: (record: ApprovalRecord) => {
      byId.set(record.id, record);
      idByTokenHash.set(record.token_hash, record.id);
    },
    get: (id: string) => byId.get(id),
    // Async to match the ApprovalLookup contract (B-10). Deliberately returns a resolved
    // promise rather than staying sync: a fake that is easier to satisfy than the real
    // interface stops being a fake and becomes a way for callers to forget an await.
    findByTokenHash: async (tokenHash: string): Promise<ApprovalRecord | undefined> => {
      const id = idByTokenHash.get(tokenHash);
      return id === undefined ? undefined : byId.get(id);
    },
    setState: (id: string, state: ApprovalState, decidedBy: string | null) => {
      const existing = byId.get(id);
      if (existing === undefined) return;
      byId.set(id, { ...existing, state, decided_by: decidedBy });
    },
  });
}

export interface ApprovalFixtureInput {
  readonly id?: string;
  readonly task_id?: string;
  readonly token: string;
  readonly requested_by?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly expires_at?: string;
  readonly state?: ApprovalState;
}

export function makeApprovalRecord(input: ApprovalFixtureInput): ApprovalRecord {
  const payload = input.payload ?? { note: 'fixture' };
  return Object.freeze({
    id: input.id ?? 'appr-1',
    task_id: input.task_id ?? 'task-0001',
    action: 'production_deploy',
    description: 'Deploy commit abc123 to production',
    payload_hash: payloadHash(payload),
    token_hash: hashToken(input.token),
    state: input.state ?? 'pending',
    requested_by: input.requested_by ?? 'worker:opencode',
    decided_by: null,
    reason: null,
    created_at: new Date(0).toISOString(),
    expires_at: input.expires_at ?? new Date(Date.now() + 600_000).toISOString(),
    decided_at: null,
  });
}

export interface FakeTaskService {
  readonly service: TaskService;
  readonly submissions: () => readonly TaskSubmission[];
  readonly reports: () => readonly ReportRequest[];
  readonly controls: () => readonly ControlRequest[];
}

export interface FakeTaskServiceOptions {
  readonly throwOnSubmit?: boolean;
  readonly hangOnSubmit?: boolean;
}

export function createFakeTaskService(options: FakeTaskServiceOptions = {}): FakeTaskService {
  const submissions: TaskSubmission[] = [];
  const reports: ReportRequest[] = [];
  const controls: ControlRequest[] = [];
  let counter = 0;

  const service: TaskService = Object.freeze({
    submit: async (input: TaskSubmission): Promise<TaskAck> => {
      if (options.throwOnSubmit === true) throw new Error('fake_submit_failure');
      if (options.hangOnSubmit === true) {
        await new Promise<void>(() => {
          /* never resolves: exercises the dispatch timeout */
        });
      }
      submissions.push(input);
      counter += 1;
      const taskId = `task-${String(counter).padStart(4, '0')}`;
      return { task_id: taskId, message: `Queued ${taskId}.` };
    },
    report: async (input: ReportRequest) => {
      reports.push(input);
      return `report:${input.kind}`;
    },
    control: async (input: ControlRequest) => {
      controls.push(input);
      return `control:${input.kind}`;
    },
  });

  return Object.freeze({
    service,
    submissions: () => Object.freeze([...submissions]),
    reports: () => Object.freeze([...reports]),
    controls: () => Object.freeze([...controls]),
  });
}

export interface TestHarness {
  readonly deps: WebhookDeps;
  readonly transport: FakeTransport;
  readonly tasks: FakeTaskService;
  readonly approvals: MutableApprovalStore;
  readonly rateLimiter: RateLimiter;
  readonly logs: () => readonly LogEntry[];
}

export const TEST_SECRET = 'test-webhook-secret-value';
export const TEST_OPERATOR = '111222333';

export interface HarnessOptions {
  readonly allowlist?: readonly string[];
  readonly secret?: string;
  readonly taskOptions?: FakeTaskServiceOptions;
  readonly now?: () => Date;
  readonly seenCapacity?: number;
  readonly dispatchTimeoutMs?: number;
  readonly transportFails?: boolean;
  /**
   * The payload hash the executor currently holds, per task.
   *
   * Defaults to `() => null`, i.e. "cannot be determined", which the dispatcher
   * treats as a mismatch and refuses. That default is deliberate: a test must
   * OPT IN to a known payload binding to exercise the approval happy path, so an
   * approval can never succeed here by accident.
   */
  readonly currentPayloadHash?: (taskId: string) => Promise<string | null> | string | null;
  /**
   * Rate-limit budgets. Omitted means the PRODUCTION defaults, so every existing
   * test runs against the real limiter rather than a disabled one — a limiter
   * that is switched off in tests is a limiter nobody has watched work.
   */
  readonly rateLimit?: Omit<RateLimitConfig, 'clock'>;
  /** Drives the limiter. Defaults to `now`, so one harness has one clock. */
  readonly rateClock?: Clock;
}

export function createHarness(options: HarnessOptions = {}): TestHarness {
  const transport = createFakeTransport({ failAll: options.transportFails });
  const tasks = createFakeTaskService(options.taskOptions);
  const approvals = createInMemoryApprovalStore();
  const logs: LogEntry[] = [];
  const now = options.now ?? (() => new Date());
  const rateLimiter = createRateLimiter({
    ...(options.rateLimit ?? {}),
    clock: options.rateClock ?? (() => now().getTime()),
  });

  const deps: WebhookDeps = Object.freeze({
    secret: options.secret ?? TEST_SECRET,
    allowlist: options.allowlist ?? Object.freeze([TEST_OPERATOR]),
    transport: transport.transport,
    tasks: tasks.service,
    approvals,
    currentPayloadHash: options.currentPayloadHash ?? (() => null),
    seen: createSeenSet(options.seenCapacity ?? 100),
    refusalGate: createRefusalGate(50),
    rateLimiter,
    now,
    log: (entry: LogEntry) => {
      logs.push(entry);
    },
    dispatchTimeoutMs: options.dispatchTimeoutMs,
  });

  return Object.freeze({
    deps,
    transport,
    tasks,
    approvals,
    rateLimiter,
    logs: () => Object.freeze([...logs]),
  });
}

export interface MessageUpdateInput {
  readonly updateId: number;
  readonly text: string;
  readonly fromId?: string | number;
  readonly chatId?: string | number;
}

export function messageUpdate(input: MessageUpdateInput): Readonly<Record<string, unknown>> {
  return Object.freeze({
    update_id: input.updateId,
    message: {
      message_id: input.updateId,
      from: { id: input.fromId ?? Number(TEST_OPERATOR), is_bot: false, first_name: 'Op' },
      chat: { id: input.chatId ?? Number(TEST_OPERATOR), type: 'private' },
      date: 0,
      text: input.text,
    },
  });
}

export function callbackUpdate(input: {
  readonly updateId: number;
  readonly queryId: string;
  readonly data: string;
  readonly fromId?: string | number;
}): Readonly<Record<string, unknown>> {
  return Object.freeze({
    update_id: input.updateId,
    callback_query: {
      id: input.queryId,
      from: { id: input.fromId ?? Number(TEST_OPERATOR), is_bot: false, first_name: 'Op' },
      data: input.data,
      message: { message_id: input.updateId, chat: { id: Number(TEST_OPERATOR), type: 'private' } },
    },
  });
}
