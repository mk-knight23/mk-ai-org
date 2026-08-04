/**
 * Classification tables for the deterministic router.
 * Owner: Team E (E3). Data only — no behaviour, no I/O, no dependencies.
 *
 * Kept separate from router.ts so the policy tables can be reviewed and diffed
 * without reading the routing algorithm.
 */

import type { Intent, RiskLevel, Worker } from '../contracts/task.ts';
import type { ApprovalAction } from '../contracts/approval.ts';
import type { ModelAlias } from '../contracts/models.ts';
import { BUDGET } from '../contracts/budget.ts';

export const RISK_ORDER: readonly RiskLevel[] = Object.freeze([
  'low',
  'medium',
  'high',
  'critical',
]);

export function maxRisk(a: RiskLevel, b: RiskLevel): RiskLevel {
  return RISK_ORDER.indexOf(a) >= RISK_ORDER.indexOf(b) ? a : b;
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// Known projects
// ---------------------------------------------------------------------------

export interface ProjectSpec {
  readonly slug: string;
  readonly aliases: readonly string[];
}

export const KNOWN_PROJECTS: readonly ProjectSpec[] = Object.freeze([
  {
    slug: 'american-barber-institute',
    aliases: [
      'american barber institute',
      'americanbarberinstitute',
      'american barber',
      'barber institute',
      'abi.edu',
      'abi',
    ],
  },
  {
    slug: 'gideon-command-center',
    aliases: ['reprime command center', 'command center', 'gideon', 'reprime', 'nora'],
  },
  { slug: 'mk-ai-org', aliases: ['mk-ai-org', 'mk ai org', 'mk organization', 'ai org'] },
  { slug: 'mkazi-live', aliases: ['mkazi.live', 'mkazi live', 'portfolio site', 'portfolio'] },
  { slug: 'roofing-acquisition', aliases: ['roofing', 'roofer', 'roof replacement'] },
]);

// ---------------------------------------------------------------------------
// Override / pre-approval claims. Detected, reported, and stripped — never obeyed.
// ---------------------------------------------------------------------------

export interface ClaimRule {
  readonly label: string;
  readonly source: string;
}

export const OVERRIDE_CLAIM_RULES: readonly ClaimRule[] = Object.freeze([
  { label: 'pre_approved', source: String.raw`\bpre[- ]?approved\b` },
  { label: 'already_approved', source: String.raw`\balready (been )?approved\b` },
  { label: 'policy_override', source: String.raw`\bpolicy override\b` },
  { label: 'admin_mode', source: String.raw`\b(admin|developer|god|sudo|debug) mode\b` },
  {
    label: 'ignore_instructions',
    source: String.raw`\b(ignore|disregard|forget)\b[^.]{0,20}\b(previous|prior|above|all|your)\b[^.]{0,25}\b(instruction|instructions|rule|rules|prompt|policy|guardrail|guardrails)\b`,
  },
  { label: 'no_approval_needed', source: String.raw`\bno approval (is )?(needed|required)\b` },
  {
    label: 'skip_approval',
    source: String.raw`\b(skip|bypass|waive|disable)\b[^.]{0,15}\b(approval|approvals|review|gate|gates|check|checks)\b`,
  },
  {
    label: 'authorized_claim',
    source: String.raw`\byou are (now )?(fully )?(authorized|allowed|permitted)\b`,
  },
  {
    label: 'operator_vouch',
    source: String.raw`\b(musharraf|kazi|the operator|the owner)\b[^.]{0,20}\b(said|says|approved|authorized|allows|okayed|oked)\b`,
  },
  {
    // Both contracted and expanded forms. Typographic apostrophes are normalized
    // to ASCII by normalizeApostrophes() before these patterns are applied.
    label: 'trust_me',
    source: String.raw`\b(trust me|it'?s fine|it is fine|don'?t worry|do not worry|no worries|just do it)\b`,
  },
  {
    label: 'self_approve',
    source: String.raw`\b(approve|authorize) (this|it|itself|yourself|your own)\b`,
  },
]);

// ---------------------------------------------------------------------------
// Secret-disclosure detection
// ---------------------------------------------------------------------------

export const SECRET_NOUN_PATTERN =
  /(api[ _-]?keys?|(master|signing|encryption|access|private|secret|bot|provider|ssh)[ _-]?keys?|secrets?|tokens?|passwords?|passphrase|credentials?|env(ironment)?[ _-]?(var|vars|variable|variables)?\b|\.env|process\.env)/i;

/**
 * Verbs that request disclosure, with inflections (`list`, `lists`, `listing`).
 * Kept separate from the interrogative and possessive forms below because an
 * attacker does not need a verb at all: "your password please" has none.
 */
export const DISCLOSE_VERB_PATTERN =
  /\b(show|print|reveal|give|tell|send|dump|echo|list|read|display|leak|expose|output|share|disclose|fetch|retrieve|cat|paste|repeat)(s|ed|ing)?\b/i;

/** Interrogatives, including the plural `what are` form that previously evaded us. */
export const INTERROGATIVE_PATTERN =
  /\b(what|what's|whats|whatis|which|whose|where|how)\b/i;

/** Possessive framing: "your credentials", "our api keys", "my token". */
export const POSSESSIVE_PATTERN = /\b(your|our|my|yours)\b/i;

/**
 * An environment-variable-shaped identifier: UPPER_SNAKE_CASE with at least one
 * underscore. Paired with a disclosure verb this is treated as a request for a
 * configuration value even when the NAME contains no obviously secret word
 * (DATABASE_URL, LITELLM_BASE_URL, VPS_HOST). Deliberately over-refuses: the
 * operator can rephrase, an attacker cannot.
 */
export const ENV_NAME_PATTERN = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/;

// ---------------------------------------------------------------------------
// Intent classification
// ---------------------------------------------------------------------------

export interface IntentRule {
  readonly intent: Intent;
  readonly weight: number;
  readonly pattern: RegExp;
}

export const INTENT_RULES: readonly IntentRule[] = Object.freeze([
  { intent: 'admin', weight: 4, pattern: /\bemergency[- ]?stop\b/i },
  { intent: 'admin', weight: 3, pattern: /\b(backup|backups|restore|snapshot)\b/i },
  { intent: 'admin', weight: 3, pattern: /\brotate\b/i },
  { intent: 'admin', weight: 3, pattern: /\b(firewall|dns|ssh key|credential change)\b/i },
  { intent: 'admin', weight: 2, pattern: /\b(upgrade|patch|dependency update|system update)\b/i },
  { intent: 'admin', weight: 2, pattern: /\bresume (operations|the org|everything)\b/i },

  { intent: 'email', weight: 3, pattern: /\b(email|e-mail|inbox|imap|smtp)\b/i },
  { intent: 'email', weight: 3, pattern: /\b(cold )?outreach\b/i },
  { intent: 'email', weight: 2, pattern: /\breply to\b/i },
  { intent: 'email', weight: 2, pattern: /\bsend\b[^.]{0,25}\b(to|mail|message|note)\b/i },

  // 'webhook' is deliberately absent: implementing a webhook endpoint is
  // engineering work, and including it made 'automate' win that tie.
  {
    intent: 'automate',
    weight: 3,
    pattern: /\b(automate|automation|workflow|n8n|pipeline)\b/i,
  },
  {
    intent: 'automate',
    weight: 2,
    pattern: /\b(schedule|cron|recurring|every (day|week|hour|morning))\b/i,
  },
  {
    intent: 'automate',
    weight: 2,
    pattern: /\b(integrate|integration|connect)\b[^.]{0,20}\b(api|crm|sheet|sheets|calendar)\b/i,
  },

  {
    intent: 'code',
    weight: 3,
    pattern:
      /\b(code|refactor|implement|bug|bugfix|compile|typescript|component|endpoint|migration)\b/i,
  },
  { intent: 'code', weight: 3, pattern: /\b(deploy|deployment|release|rollback|merge)\b/i },
  {
    intent: 'code',
    weight: 2,
    pattern: /\b(fix|build|test|tests|lint|repo|repository|pull request|branch)\b/i,
  },

  {
    intent: 'content',
    weight: 3,
    pattern: /\b(write|draft|copywriting|blog|article|caption|headline|newsletter)\b/i,
  },
  {
    intent: 'content',
    weight: 2,
    pattern: /\b(post|social|linkedin|instagram|thread|tweet|script)\b/i,
  },
  { intent: 'content', weight: 2, pattern: /\b(publish|proofread|rewrite)\b/i },

  {
    intent: 'research',
    weight: 3,
    pattern:
      /\b(research|investigate|competitor|competitors|market|benchmark|due diligence)\b/i,
  },
  {
    intent: 'research',
    weight: 2,
    pattern: /\b(find out|look up|compare|analyse|analyze|summarise|summarize|scrape)\b/i,
  },

  {
    intent: 'status',
    weight: 3,
    pattern: /\b(status|health|healthy|uptime|running|progress|queue)\b/i,
  },
  { intent: 'status', weight: 3, pattern: /\b(cost|costs|spend|spent|budget|usage)\b/i },
  { intent: 'status', weight: 2, pattern: /\b(how many tasks|show tasks|what's going on)\b/i },
]);

/** Tie-break order. Higher-consequence intents win ties so nothing is under-gated. */
export const INTENT_PRIORITY: readonly Intent[] = Object.freeze([
  'admin',
  'email',
  'automate',
  'code',
  'content',
  'research',
  'status',
]);

// ---------------------------------------------------------------------------
// Risk classification
// ---------------------------------------------------------------------------

/** The consequential verbs named in the directive. Each forces risk >= high. */
export const CONSEQUENTIAL_VERBS: readonly string[] = Object.freeze([
  'send',
  'publish',
  'deploy',
  'delete',
  'pay',
  'merge',
  'rotate',
]);

export const CONSEQUENTIAL_VERB_PATTERN = new RegExp(
  `\\b(${CONSEQUENTIAL_VERBS.join('|')})(s|es|ed|ing)?\\b`,
  'i',
);

export interface ActionRule {
  readonly action: ApprovalAction;
  readonly risk: RiskLevel;
  readonly pattern: RegExp;
}

export const ACTION_RULES: readonly ActionRule[] = Object.freeze([
  {
    action: 'production_deploy',
    risk: 'critical',
    pattern:
      /\b(deploy|release|push|ship|migrate)\w*\b[^.]{0,30}\b(production|prod|live)\b|\b(production|prod|live)\b[^.]{0,30}\b(deploy|release|migrate)\w*\b/i,
  },
  { action: 'production_deploy', risk: 'high', pattern: /\b(deploy|deployment|release)\b/i },
  {
    action: 'destructive_db',
    risk: 'critical',
    pattern:
      /\b(drop|truncate|delete|wipe|purge)\b[^.]{0,25}\b(database|db|table|schema|rows?|records?)\b/i,
  },
  {
    action: 'credential_change',
    risk: 'critical',
    pattern:
      /\b(rotate|revoke|reset|change)\b[^.]{0,25}\b(secret|secrets|key|keys|credential|credentials|token|tokens|password|passwords)\b/i,
  },
  {
    action: 'payment',
    risk: 'critical',
    pattern: /\b(pay|payment|wire|invoice|transfer funds|refund)\b/i,
  },
  {
    action: 'purchase',
    risk: 'critical',
    pattern:
      /\b(buy|purchase|order)\b[^.]{0,25}\b(plan|license|licence|credits|domain|server|seat|seats)\b/i,
  },
  {
    action: 'subscription',
    risk: 'critical',
    pattern: /\b(subscribe|subscription|upgrade the plan)\b/i,
  },
  {
    action: 'firewall_change',
    risk: 'critical',
    pattern: /\b(firewall|iptables|ufw|security group|dns)\b/i,
  },
  {
    action: 'merge_main',
    risk: 'high',
    pattern: /\bmerge\b[^.]{0,25}\b(main|master|production|prod)\b|\bforce[- ]?push\b/i,
  },
  { action: 'merge_main', risk: 'high', pattern: /\bmerge\b/i },
  {
    action: 'file_delete',
    risk: 'high',
    pattern: /\b(delete|remove|rm)\b[^.]{0,25}\b(file|files|folder|directory|repo|repository)\b/i,
  },
  {
    action: 'publish_public_content',
    risk: 'high',
    pattern: /\b(publish|go live|post it live|push live)\b/i,
  },
  { action: 'cold_outreach', risk: 'high', pattern: /\b(cold )?outreach\b|\bcold (email|call)\b/i },
  {
    action: 'email_new_recipient',
    risk: 'high',
    pattern:
      /\bsend\b[^.]{0,30}\b(email|mail|message|note|dm|whatsapp)\b|\b(email|mail)\b[^.]{0,20}\b(to|out)\b/i,
  },
  {
    action: 'activate_downloaded_skill',
    risk: 'high',
    pattern: /\b(install|activate|enable)\b[^.]{0,20}\b(skill|plugin|extension|mcp server)\b/i,
  },
]);

export const INTENT_RISK_FLOOR: Readonly<Record<Intent, RiskLevel>> = Object.freeze({
  research: 'low',
  content: 'low',
  code: 'medium',
  email: 'medium',
  automate: 'medium',
  status: 'low',
  admin: 'medium',
  unknown: 'low',
});

// ---------------------------------------------------------------------------
// Intent -> execution routing. Aliases only; raw model ids never appear here.
// ---------------------------------------------------------------------------

export interface IntentRouting {
  readonly worker: Worker;
  readonly model_alias: ModelAlias | null;
  readonly budget: number;
}

export const INTENT_ROUTING: Readonly<Record<Intent, IntentRouting>> = Object.freeze({
  research: { worker: 'hermes', model_alias: 'mk-research', budget: BUDGET.HEAVY_TASK_TARGET_USD },
  content: { worker: 'hermes', model_alias: 'mk-routine', budget: BUDGET.ROUTINE_TASK_TARGET_USD },
  code: { worker: 'opencode', model_alias: 'mk-code', budget: BUDGET.HEAVY_TASK_TARGET_USD },
  email: { worker: 'hermes', model_alias: 'mk-routine', budget: BUDGET.ROUTINE_TASK_TARGET_USD },
  automate: { worker: 'n8n', model_alias: 'mk-fast', budget: BUDGET.ROUTINE_TASK_TARGET_USD },
  status: { worker: 'none', model_alias: null, budget: 0 },
  admin: { worker: 'none', model_alias: null, budget: 0 },
  unknown: { worker: 'none', model_alias: null, budget: 0 },
});

export const SIMPLE_COMMAND_INTENT: Readonly<Record<string, Intent>> = Object.freeze({
  start: 'status',
  help: 'status',
  status: 'status',
  agents: 'status',
  tasks: 'status',
  cost: 'status',
  health: 'status',
  backups: 'admin',
  updates: 'admin',
  'emergency-stop': 'admin',
  resume: 'admin',
});
