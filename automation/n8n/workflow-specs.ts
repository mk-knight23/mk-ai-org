/**
 * Frozen-contract-derived policy constants and the per-workflow declarations the
 * validator checks against. Split out of validate-workflows.ts to keep each code
 * file small.
 *
 * Node v26 native TypeScript: erasable syntax only, zero npm dependencies.
 */

import { APPROVAL_TTL_SECONDS, TOKEN_BYTES } from '../../packages/contracts/approval.ts';
import { BUDGET } from '../../packages/contracts/budget.ts';
import { SERVICE_PORTS } from '../../packages/contracts/sql.ts';

export type Severity = 'P0' | 'P1';

export interface Finding {
  check: string;
  severity: Severity;
  message: string;
  node?: string;
}

export interface WorkflowSpec {
  file: string;
  purpose: string;
  triggerKind: 'webhook' | 'schedule';
  /** The workflow must contain a node tagged mk:idempotency-guard dominating all writes. */
  requiresIdempotencyGuard: boolean;
  /** Workflow mints one-time secrets, so n8n must not retain its execution data. */
  mustNotPersistExecutionData: boolean;
  /** Literals that tie the workflow to a frozen contract value. */
  requiredContractLiterals: readonly string[];
}

export const EXPECTED_TIMEZONE = 'Asia/Kolkata';

export const TAG_SECRET_VERIFY = 'mk:secret-verify';
export const TAG_IDEMPOTENCY_GUARD = 'mk:idempotency-guard';
export const TAG_APPROVAL_GATE = 'mk:approval-gate';

/** Accepted ways of naming the LiteLLM gateway. Anything else is not the gateway. */
export const GATEWAY_URL_MARKERS: readonly string[] = [
  '$env.LITELLM_BASE_URL',
  'mk-litellm:' + String(SERVICE_PORTS.litellm),
];

/**
 * Hostnames of ALLOWED providers. Permitted in the model policy, but forbidden in a
 * workflow: every model call must go through the gateway so keys, budget and audit
 * stay in one place.
 */
export const DIRECT_PROVIDER_HOSTS: readonly string[] = [
  'api.deepseek.com',
  'dashscope.aliyuncs.com',
  'dashscope-intl.aliyuncs.com',
  'open.bigmodel.cn',
  'api.z.ai',
  'api.moonshot.cn',
  'api.moonshot.ai',
  'api.minimax.chat',
  'api.minimaxi.chat',
  'aip.baidubce.com',
  'qianfan.baidubce.com',
  'localhost:11434',
  '127.0.0.1:11434',
];

export const SECRET_KEY_RE =
  /\b(api[-_]?keys?|apikey|secrets?|tokens?|passwords?|passwd|pwd|authorization|auth[-_]?tokens?|access[-_]?keys?|private[-_]?keys?|bot[-_]?tokens?)\b/i;

export interface SecretShape {
  name: string;
  re: RegExp;
}

export const SECRET_VALUE_SHAPES: readonly SecretShape[] = [
  { name: 'telegram-bot-token', re: /\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/ },
  { name: 'sk-prefixed-api-key', re: /\bsk-[A-Za-z0-9_-]{16,}/ },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
  { name: 'long-hex-blob', re: /\b[0-9a-fA-F]{32,}\b/ },
  { name: 'long-base64-blob', re: /(^|[^A-Za-z0-9+/])[A-Za-z0-9+/]{40,}={0,2}([^A-Za-z0-9+/=]|$)/ },
  { name: 'pem-private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

export const WORKFLOW_SPECS: readonly WorkflowSpec[] = [
  {
    file: '01-task-intake.json',
    purpose: 'Task intake from the Telegram/OpenClaw layer',
    triggerKind: 'webhook',
    requiresIdempotencyGuard: true,
    mustNotPersistExecutionData: false,
    requiredContractLiterals: ['idempotency_key', 'ON CONFLICT (idempotency_key) DO NOTHING'],
  },
  {
    file: '02-daily-brief.json',
    purpose: 'Daily operator brief at a fixed IST time',
    triggerKind: 'schedule',
    requiresIdempotencyGuard: false,
    mustNotPersistExecutionData: false,
    requiredContractLiterals: [],
  },
  {
    file: '03-health-monitor.json',
    purpose: 'Component health, one bounded restart, incident escalation',
    triggerKind: 'schedule',
    requiresIdempotencyGuard: false,
    mustNotPersistExecutionData: false,
    requiredContractLiterals: ['ON CONFLICT (component, window_start) DO NOTHING'],
  },
  {
    file: '04-approval-manager.json',
    purpose: 'Approval creation, payload binding, decision validation',
    triggerKind: 'webhook',
    requiresIdempotencyGuard: false,
    mustNotPersistExecutionData: true,
    requiredContractLiterals: [
      'APPROVAL_TTL_SECONDS = ' + String(APPROVAL_TTL_SECONDS),
      'TOKEN_BYTES = ' + String(TOKEN_BYTES),
      'self_approval',
      'requested_by',
      'decided_by',
    ],
  },
  {
    file: '05-email-intake-draft.json',
    purpose: 'Inbound mail classify, link, draft, route to approval',
    triggerKind: 'webhook',
    requiresIdempotencyGuard: true,
    mustNotPersistExecutionData: false,
    requiredContractLiterals: [
      'ON CONFLICT (message_id, action_kind) DO NOTHING',
      'email_new_recipient',
    ],
  },
  {
    file: '06-cost-monitor.json',
    purpose: 'Budget thresholds and hard stop enforcement',
    triggerKind: 'schedule',
    requiresIdempotencyGuard: false,
    mustNotPersistExecutionData: false,
    requiredContractLiterals: [
      'DAILY_WARNING_USD = ' + String(BUDGET.DAILY_WARNING_USD),
      'MONTHLY_WARNING_USD = ' + String(BUDGET.MONTHLY_WARNING_USD),
      'MONTHLY_HARD_STOP_USD = ' + String(BUDGET.MONTHLY_HARD_STOP_USD),
      'MAX_CONCURRENT_EXPENSIVE_JOBS = ' + String(BUDGET.MAX_CONCURRENT_EXPENSIVE_JOBS),
    ],
  },
  {
    file: '07-backup-report.json',
    purpose: 'Backup, checksum, retention and restore-test report',
    triggerKind: 'schedule',
    requiresIdempotencyGuard: false,
    mustNotPersistExecutionData: false,
    requiredContractLiterals: ['checksum_verified', 'restore_tests'],
  },
  {
    file: '08-emergency-stop.json',
    purpose: 'Emergency stop, controlled resume, status',
    triggerKind: 'webhook',
    requiresIdempotencyGuard: false,
    mustNotPersistExecutionData: false,
    requiredContractLiterals: ['emergency.stop', 'emergency.resume', 'keep_status_endpoint'],
  },
];

export function finding(check: string, severity: Severity, message: string, node?: string): Finding {
  return node === undefined ? { check, severity, message } : { check, severity, message, node };
}
