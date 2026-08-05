/**
 * Approval integrity.
 *
 * The threat model this code is written against:
 *  - A leaked database dump must not yield a usable approval token  -> only sha256(token) is stored.
 *  - A captured token must not be replayable                        -> single use, conditional UPDATE.
 *  - An approved payload must not be swappable for another          -> canonical payload hash binding.
 *  - A stale approval must not stay valid forever                   -> TTL from the frozen contract.
 *  - The requester must not be able to approve their own action     -> self-approval refused here AND by a CHECK.
 *  - Token comparison must not leak byte positions                  -> crypto.timingSafeEqual.
 *
 * Every rejection path returns an ApprovalFailureReason from the frozen contract.
 *
 * TOKEN ENCODING: base64url, per decision record D-0008. TOKEN_BYTES stays 32, so the
 * entropy is unchanged at 256 bits; base64url simply carries those 32 bytes in 43
 * characters where hex needed 64, and the 21 characters saved are what let the token
 * fit inside Telegram's 64-byte callback_data limit. The hex token could not travel in
 * an inline-keyboard button at all. Truncating hex was rejected: entropy is never
 * traded for a formatting constraint. Hashing and storage are unchanged -- only
 * sha256(token) is ever persisted, and comparison stays constant-time.
 */

import { Buffer } from 'node:buffer';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AsyncSqlClient } from '../contracts/sql.ts';
import type {
  ApprovalAction,
  ApprovalFailureReason,
  ApprovalRecord,
  ApprovalState,
} from '../contracts/approval.ts';
import { APPROVAL_TTL_SECONDS, TOKEN_BYTES } from '../contracts/approval.ts';
import { canonicalHash } from './canonical-json.ts';
import { addSeconds, systemClock, uuidSource } from './clock.ts';
import type { Clock, IdSource } from './clock.ts';
import { appendEvent } from './event-store.ts';

const APPROVAL_COLUMNS = `id, task_id, action, description, payload_hash, token_hash, state,
  requested_by, decided_by, reason, created_at, expires_at, decided_at`;

/**
 * Telegram's hard limit on `callback_data`, in bytes. Owned by the transport, mirrored
 * here because the token has to fit inside it and core is what mints the token.
 */
export const TELEGRAM_CALLBACK_DATA_MAX_BYTES = 64;

/**
 * Bytes reserved for the action prefix the approval card prepends to the token
 * (`approve:` / `reject:` and similar). Deliberately conservative: the measured prefix
 * in packages/telegram/approval-card.ts is far smaller, and the real prefix is Team E's
 * to change. Reserving generously here means this budget stays valid if their prefix
 * grows, and it is still tight enough to reject a 64-character hex token.
 */
export const CALLBACK_ACTION_PREFIX_RESERVE_BYTES = 16;

/** The largest token, in bytes, that can still fit a callback payload. */
export const APPROVAL_TOKEN_MAX_BYTES =
  TELEGRAM_CALLBACK_DATA_MAX_BYTES - CALLBACK_ACTION_PREFIX_RESERVE_BYTES;

/**
 * Unpadded base64url characters needed for TOKEN_BYTES bytes. Derived from the frozen
 * contract rather than hard-coded, so changing TOKEN_BYTES cannot silently desync it.
 * 32 bytes -> ceil(256 / 6) -> 43 characters.
 */
export const APPROVAL_TOKEN_CHARS = Math.ceil((TOKEN_BYTES * 8) / 6);

/** base64url alphabet. No `+`, no `/`, and no `=` padding. */
export const APPROVAL_TOKEN_ALPHABET = /^[A-Za-z0-9_-]+$/;

/**
 * Shape check for an inbound token. Cheap enough for the gateway to run before touching
 * the database. A malformed token that reaches decide() anyway still fails closed as
 * `token_mismatch`, so this is defence in depth, not the security boundary.
 */
export function isWellFormedApprovalToken(token: string): boolean {
  return token.length === APPROVAL_TOKEN_CHARS && APPROVAL_TOKEN_ALPHABET.test(token);
}

/**
 * Mints one single-use approval token: TOKEN_BYTES of CSPRNG entropy, base64url encoded.
 * `.toString('base64url')` emits no padding, so nothing needs stripping.
 */
export function mintApprovalToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

export interface RequestApprovalInput {
  readonly taskId: string;
  readonly action: ApprovalAction;
  /** Exactly what the operator will see. Must describe the real effect. */
  readonly description: string;
  readonly payload: unknown;
  readonly requestedBy: string;
  /** Defaults to APPROVAL_TTL_SECONDS from the frozen contract. */
  readonly ttlSeconds?: number;
}

export interface RequestApprovalResult {
  readonly approval: ApprovalRecord;
  /**
   * The raw one-time token, base64url, APPROVAL_TOKEN_CHARS long. Returned once,
   * never stored, never logged. Short enough to ride in a Telegram callback payload.
   */
  readonly token: string;
}

export type Decision = 'approve' | 'reject';

export interface DecideInput {
  readonly approvalId: string;
  readonly token: string;
  /** The payload the executor is actually holding right now. */
  readonly payloadAtDecisionTime: unknown;
  readonly decidedBy: string;
  readonly decision: Decision;
  readonly reason?: string;
}

export type ApprovalOutcome =
  | { readonly ok: true; readonly approval: ApprovalRecord }
  | { readonly ok: false; readonly reason: ApprovalFailureReason };

export interface ApprovalServiceDeps {
  readonly client: AsyncSqlClient;
  readonly clock?: Clock;
  readonly ids?: IdSource;
  /** When set, only these ids may decide. Anyone else gets `unauthorized_user`. */
  readonly authorizedDeciders?: readonly string[];
}

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Constant-time hex digest comparison. Length mismatch is a mismatch, not a throw. */
export function digestsMatch(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length) return false;
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function rowToApproval(row: Record<string, unknown>): ApprovalRecord {
  return {
    id: String(row.id),
    task_id: String(row.task_id),
    action: row.action as ApprovalAction,
    description: String(row.description),
    payload_hash: String(row.payload_hash),
    token_hash: String(row.token_hash),
    state: row.state as ApprovalState,
    requested_by: String(row.requested_by),
    decided_by: row.decided_by === null || row.decided_by === undefined ? null : String(row.decided_by),
    reason: row.reason === null || row.reason === undefined ? null : String(row.reason),
    created_at: String(row.created_at),
    expires_at: String(row.expires_at),
    decided_at: row.decided_at === null || row.decided_at === undefined ? null : String(row.decided_at),
  };
}

export class ApprovalService {
  #client: AsyncSqlClient;
  #clock: Clock;
  #ids: IdSource;
  #authorized: readonly string[] | null;

  constructor(deps: ApprovalServiceDeps) {
    this.#client = deps.client;
    this.#clock = deps.clock ?? systemClock;
    this.#ids = deps.ids ?? uuidSource;
    this.#authorized = deps.authorizedDeciders ?? null;
  }

  async getApproval(approvalId: string): Promise<ApprovalRecord | undefined> {
    const row = await this.#client.get<Record<string, unknown>>(
      `SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE id = ?`,
      [approvalId],
    );
    return row === undefined ? undefined : rowToApproval(row);
  }

  /**
   * Creates a pending approval and returns the raw token exactly once.
   * Only sha256(token) reaches the database.
   */
  async requestApproval(input: RequestApprovalInput): Promise<RequestApprovalResult> {
    const token = mintApprovalToken();
    const tokenHash = hashToken(token);
    const payloadHash = canonicalHash(input.payload);
    const createdAt = this.#clock.now();
    const expiresAt = addSeconds(createdAt, input.ttlSeconds ?? APPROVAL_TTL_SECONDS);
    const id = this.#ids.next();

    const approval = await this.#client.transaction(async () => {
      await this.#client.run(
        `INSERT INTO approvals (id, task_id, action, description, payload_hash, token_hash, state,
           requested_by, decided_by, reason, created_at, expires_at, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, ?, ?, NULL)`,
        [
          id,
          input.taskId,
          input.action,
          input.description,
          payloadHash,
          tokenHash,
          input.requestedBy,
          createdAt,
          expiresAt,
        ],
      );

      await appendEvent(
        this.#client,
        {
          type: 'approval.requested',
          idempotency_key: `approval.requested:${id}`,
          task_id: input.taskId,
          actor: input.requestedBy,
          // payload_hash is safe to log; the token and raw payload are not.
          summary: `approval requested for ${input.action}: ${input.description} (payload ${payloadHash.slice(0, 12)})`,
          payload: { approval_id: id, action: input.action, payload_hash: payloadHash, expires_at: expiresAt },
          occurred_at: createdAt,
        },
        this.#clock,
        this.#ids,
      );

      const stored = await this.getApproval(id);
      if (stored === undefined) throw new Error(`approval ${id} vanished immediately after insert`);
      return stored;
    });

    return { approval, token };
  }

  /**
   * Decides a pending approval. Checks run cheapest-and-least-revealing first;
   * identity checks come after cryptographic ones so a bad token learns nothing
   * about who is allowed to approve.
   */
  decide(input: DecideInput): Promise<ApprovalOutcome> {
    return this.#client.transaction(async (): Promise<ApprovalOutcome> => {
      const approval = await this.getApproval(input.approvalId);
      if (approval === undefined) return { ok: false, reason: 'not_found' };
      if (approval.state !== 'pending') return { ok: false, reason: 'already_decided' };

      if (this.#isExpired(approval)) {
        await this.#markExpired(approval);
        return { ok: false, reason: 'expired' };
      }

      if (!digestsMatch(hashToken(input.token), approval.token_hash)) {
        return { ok: false, reason: 'token_mismatch' };
      }

      if (!digestsMatch(canonicalHash(input.payloadAtDecisionTime), approval.payload_hash)) {
        return { ok: false, reason: 'payload_mismatch' };
      }

      if (this.#authorized !== null && !this.#authorized.includes(input.decidedBy)) {
        return { ok: false, reason: 'unauthorized_user' };
      }

      if (input.decidedBy === approval.requested_by) {
        return { ok: false, reason: 'self_approval' };
      }

      const decidedAt = this.#clock.now();
      const nextState: ApprovalState = input.decision === 'approve' ? 'approved' : 'rejected';

      const updated = await this.#client.run(
        `UPDATE approvals SET state = ?, decided_by = ?, reason = ?, decided_at = ?
           WHERE id = ? AND state = 'pending'`,
        [nextState, input.decidedBy, input.reason ?? null, decidedAt, approval.id],
      );
      // Lost the race with a concurrent decider: the token is already spent.
      if (updated.changes !== 1) return { ok: false, reason: 'already_decided' };

      await appendEvent(
        this.#client,
        {
          type: 'approval.decided',
          idempotency_key: `approval.decided:${approval.id}`,
          task_id: approval.task_id,
          actor: input.decidedBy,
          summary: `approval ${nextState} for ${approval.action} by ${input.decidedBy}`,
          payload: {
            approval_id: approval.id,
            action: approval.action,
            state: nextState,
            payload_hash: approval.payload_hash,
          },
          occurred_at: decidedAt,
        },
        this.#clock,
        this.#ids,
      );

      const after = await this.getApproval(approval.id);
      if (after === undefined) throw new Error(`approval ${approval.id} vanished during decide`);
      return { ok: true, approval: after };
    });
  }

  /**
   * Marks an approved approval as consumed at the moment the guarded action runs.
   * A second consume of the same approval fails with `already_decided`.
   */
  consume(approvalId: string, token: string, payload: unknown): Promise<ApprovalOutcome> {
    return this.#client.transaction(async (): Promise<ApprovalOutcome> => {
      const approval = await this.getApproval(approvalId);
      if (approval === undefined) return { ok: false, reason: 'not_found' };
      if (approval.state !== 'approved') return { ok: false, reason: 'already_decided' };
      if (this.#isExpired(approval)) {
        await this.#markExpired(approval);
        return { ok: false, reason: 'expired' };
      }
      if (!digestsMatch(hashToken(token), approval.token_hash)) {
        return { ok: false, reason: 'token_mismatch' };
      }
      if (!digestsMatch(canonicalHash(payload), approval.payload_hash)) {
        return { ok: false, reason: 'payload_mismatch' };
      }

      const updated = await this.#client.run(
        "UPDATE approvals SET state = 'consumed' WHERE id = ? AND state = 'approved'",
        [approvalId],
      );
      if (updated.changes !== 1) return { ok: false, reason: 'already_decided' };

      const after = await this.getApproval(approvalId);
      if (after === undefined) throw new Error(`approval ${approvalId} vanished during consume`);
      return { ok: true, approval: after };
    });
  }

  /** Sweeps pending approvals whose TTL has elapsed. Returns how many expired. */
  async expireStale(): Promise<number> {
    const now = this.#clock.now();
    const result = await this.#client.run(
      "UPDATE approvals SET state = 'expired' WHERE state = 'pending' AND expires_at <= ?",
      [now],
    );
    return result.changes;
  }

  #isExpired(approval: ApprovalRecord): boolean {
    return this.#clock.epochMs() >= Date.parse(approval.expires_at);
  }

  async #markExpired(approval: ApprovalRecord): Promise<void> {
    await this.#client.run(
      "UPDATE approvals SET state = 'expired' WHERE id = ? AND state = 'pending'",
      [approval.id],
    );
  }
}
