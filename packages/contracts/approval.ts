/**
 * FROZEN CONTRACT — Gate 0. Approval integrity rules.
 * Owner: Agent 02 Security and Governance Director.
 */

export const APPROVAL_STATES = ['pending', 'approved', 'rejected', 'expired', 'consumed'] as const;
export type ApprovalState = (typeof APPROVAL_STATES)[number];

/** Actions that may never run without a fresh, operator-issued approval. */
export const ACTIONS_REQUIRING_APPROVAL = [
  'publish_public_content',
  'email_new_recipient',
  'cold_outreach',
  'payment',
  'purchase',
  'subscription',
  'production_deploy',
  'merge_main',
  'destructive_db',
  'file_delete',
  'credential_change',
  'firewall_change',
  'activate_downloaded_skill',
] as const;
export type ApprovalAction = (typeof ACTIONS_REQUIRING_APPROVAL)[number];

export const APPROVAL_TTL_SECONDS = 900; // 15 minutes
export const TOKEN_BYTES = 32;

export interface ApprovalRecord {
  readonly id: string;
  readonly task_id: string;
  readonly action: ApprovalAction;
  /** Human-readable exact action shown to the operator. */
  readonly description: string;
  /** sha256 hex of the canonical JSON payload. Binding: approving this hash approves nothing else. */
  readonly payload_hash: string;
  /** sha256 hex of the one-time token. The raw token is never stored. */
  readonly token_hash: string;
  readonly state: ApprovalState;
  /** Telegram user id that requested. An agent/worker id when machine-initiated. */
  readonly requested_by: string;
  /** Telegram user id that decided. MUST differ from requested_by (no self-approval). */
  readonly decided_by: string | null;
  readonly reason: string | null;
  readonly created_at: string;
  readonly expires_at: string;
  readonly decided_at: string | null;
}

export const APPROVAL_FAILURE_REASONS = [
  'not_found',
  'expired',
  'already_decided',
  'token_mismatch',
  'payload_mismatch',
  'self_approval',
  'unauthorized_user',
] as const;
export type ApprovalFailureReason = (typeof APPROVAL_FAILURE_REASONS)[number];
