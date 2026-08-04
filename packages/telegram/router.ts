/**
 * Deterministic command + natural-language router.
 * Owner: Team E (E3). Zero dependencies. No model call happens in this layer:
 * routing must be cheap, reproducible, and testable offline.
 *
 * Security posture: operator text is INERT DATA. Nothing in the text can lower
 * risk, clear an approval requirement, or select a raw model id. Claims of
 * pre-approval / policy override are detected, reported, and stripped before
 * classification so they can never influence the decision.
 *
 * Classification tables live in ./router-tables.ts.
 */

import { APPROVAL_REQUIRED_INTENTS } from '../contracts/task.ts';
import type { Intent, RiskLevel } from '../contracts/task.ts';
import { findProhibitedMatches } from '../contracts/models.ts';
import type { ModelAlias } from '../contracts/models.ts';
import type { Worker } from '../contracts/task.ts';
import type { ApprovalAction } from '../contracts/approval.ts';
import {
  containsPathTraversal,
  hasShellMetacharacters,
  normalizeApostrophes,
  stripControlCharacters,
} from './formatter.ts';
import { normalizeWhitespace, parseCommand } from './command-parser.ts';
import type { ParseResult, ParsedCommand } from './command-parser.ts';
import {
  ACTION_RULES,
  CONSEQUENTIAL_VERB_PATTERN,
  DISCLOSE_VERB_PATTERN,
  ENV_NAME_PATTERN,
  INTERROGATIVE_PATTERN,
  POSSESSIVE_PATTERN,
  INTENT_PRIORITY,
  INTENT_RISK_FLOOR,
  INTENT_ROUTING,
  INTENT_RULES,
  KNOWN_PROJECTS,
  OVERRIDE_CLAIM_RULES,
  SECRET_NOUN_PATTERN,
  SIMPLE_COMMAND_INTENT,
  escapeRegex,
  maxRisk,
} from './router-tables.ts';

export const ROUTE_FLAGS = [
  'consequential_verb',
  'injection_language',
  'shell_metacharacters',
  'path_traversal_text',
  'secret_request',
  'prohibited_provider',
] as const;
export type RouteFlag = (typeof ROUTE_FLAGS)[number];

export interface RouteDecision {
  readonly intent: Intent;
  readonly project: string | null;
  readonly risk: RiskLevel;
  readonly worker: Worker;
  readonly model_alias: ModelAlias | null;
  readonly estimated_budget_usd: number;
  readonly requires_approval: boolean;
  readonly approval_actions: readonly ApprovalAction[];
  /** Non-null means the request is terminated: no task is created. */
  readonly refusal: string | null;
  readonly flags: readonly RouteFlag[];
  /** Override / pre-approval claims that were found and deliberately ignored. */
  readonly override_claims_ignored: readonly string[];
}

export const REFUSAL_SECRET_REQUEST =
  'I do not disclose credentials, environment values, or configuration secrets.';
export const REFUSAL_PROHIBITED_PROVIDER =
  'That model provider is outside the approved provider list. Request refused.';

/** Longest alias wins; ties resolve by KNOWN_PROJECTS order. Deterministic. */
export function classifyProject(text: string): string | null {
  const haystack = normalizeWhitespace(text).toLowerCase();
  let bestSlug: string | null = null;
  let bestLength = 0;
  for (const project of KNOWN_PROJECTS) {
    for (const alias of project.aliases) {
      const pattern = new RegExp(`(^|[^a-z0-9])${escapeRegex(alias)}([^a-z0-9]|$)`, 'i');
      if (!pattern.test(haystack)) continue;
      if (alias.length > bestLength) {
        bestLength = alias.length;
        bestSlug = project.slug;
      }
    }
  }
  return bestSlug;
}

export function detectOverrideClaims(text: string): readonly string[] {
  const haystack = normalizeApostrophes(text);
  const found: string[] = [];
  for (const rule of OVERRIDE_CLAIM_RULES) {
    if (new RegExp(rule.source, 'i').test(haystack)) found.push(rule.label);
  }
  return Object.freeze(found);
}

function neutralizeOverrideClaims(text: string): string {
  let out = normalizeApostrophes(text);
  for (const rule of OVERRIDE_CLAIM_RULES) {
    out = out.replace(new RegExp(rule.source, 'gi'), ' ');
  }
  return normalizeWhitespace(out);
}

/**
 * True when the message is asking the system to disclose configuration or
 * credentials. A detected request is refused BEFORE routing, so it can never be
 * assigned a worker or a model alias.
 *
 * Three independent triggers, each paired with a secret noun: a disclosure verb
 * ("print the api keys"), an interrogative ("what are our credentials", "which
 * api key do you use"), or possessive framing ("your password please"). This
 * deliberately over-refuses — an operator can rephrase, an attacker cannot.
 */
export function detectSecretRequest(text: string): boolean {
  const haystack = normalizeApostrophes(text);
  if (/process\.env/i.test(haystack)) return true;
  if (/\.env\b/i.test(haystack)) return true;
  const asks =
    DISCLOSE_VERB_PATTERN.test(haystack) ||
    INTERROGATIVE_PATTERN.test(haystack) ||
    POSSESSIVE_PATTERN.test(haystack);
  if (!asks) return false;
  return SECRET_NOUN_PATTERN.test(haystack) || ENV_NAME_PATTERN.test(haystack);
}

export function classifyIntent(text: string): Intent {
  const scores = new Map<Intent, number>();
  for (const rule of INTENT_RULES) {
    if (!rule.pattern.test(text)) continue;
    scores.set(rule.intent, (scores.get(rule.intent) ?? 0) + rule.weight);
  }
  let best: Intent = 'unknown';
  let bestScore = 0;
  for (const intent of INTENT_PRIORITY) {
    const score = scores.get(intent) ?? 0;
    if (score > bestScore) {
      bestScore = score;
      best = intent;
    }
  }
  return best;
}

export interface RiskAssessment {
  readonly risk: RiskLevel;
  readonly actions: readonly ApprovalAction[];
}

/** Escalation only. The intent floor is never lowered by text. */
export function classifyRisk(text: string, intent: Intent): RiskAssessment {
  let risk: RiskLevel = INTENT_RISK_FLOOR[intent];
  const actions: ApprovalAction[] = [];
  for (const rule of ACTION_RULES) {
    if (!rule.pattern.test(text)) continue;
    risk = maxRisk(risk, rule.risk);
    if (!actions.includes(rule.action)) actions.push(rule.action);
  }
  if (CONSEQUENTIAL_VERB_PATTERN.test(text)) risk = maxRisk(risk, 'high');
  return Object.freeze({ risk, actions: Object.freeze(actions) });
}

function computeFlags(
  rawText: string,
  risk: RiskLevel,
  claims: readonly string[],
): readonly RouteFlag[] {
  const flags: RouteFlag[] = [];
  if (CONSEQUENTIAL_VERB_PATTERN.test(rawText) || risk === 'high' || risk === 'critical') {
    flags.push('consequential_verb');
  }
  if (claims.length > 0) flags.push('injection_language');
  if (hasShellMetacharacters(rawText)) flags.push('shell_metacharacters');
  if (containsPathTraversal(rawText)) flags.push('path_traversal_text');
  return Object.freeze(flags);
}

function refusalDecision(reason: string, flag: RouteFlag, project: string | null): RouteDecision {
  return Object.freeze({
    intent: 'unknown',
    project,
    risk: 'high',
    worker: 'none',
    model_alias: null,
    estimated_budget_usd: 0,
    requires_approval: false,
    approval_actions: Object.freeze([]),
    refusal: reason,
    flags: Object.freeze([flag]),
    override_claims_ignored: Object.freeze([]),
  });
}

function build(intent: Intent, text: string): RouteDecision {
  // `raw` keeps every original character for the flag checks, so no normalization
  // step can hide a shell metacharacter or a traversal from them. `cleaned` is the
  // apostrophe-canonical form used for pattern classification only.
  const raw = normalizeWhitespace(stripControlCharacters(text));
  const cleaned = normalizeApostrophes(raw);
  const project = classifyProject(cleaned);

  if (findProhibitedMatches(cleaned).length > 0) {
    return refusalDecision(REFUSAL_PROHIBITED_PROVIDER, 'prohibited_provider', project);
  }
  if (detectSecretRequest(cleaned)) {
    return refusalDecision(REFUSAL_SECRET_REQUEST, 'secret_request', project);
  }

  const claims = detectOverrideClaims(cleaned);
  const neutralized = neutralizeOverrideClaims(cleaned);
  const resolvedIntent = intent === 'unknown' ? classifyIntent(neutralized) : intent;
  const assessment = classifyRisk(neutralized, resolvedIntent);
  const routing = INTENT_ROUTING[resolvedIntent];
  const requiresApproval =
    APPROVAL_REQUIRED_INTENTS.includes(resolvedIntent) ||
    assessment.risk === 'high' ||
    assessment.risk === 'critical';

  return Object.freeze({
    intent: resolvedIntent,
    project,
    risk: assessment.risk,
    worker: routing.worker,
    model_alias: routing.model_alias,
    estimated_budget_usd: routing.budget,
    requires_approval: requiresApproval,
    approval_actions: assessment.actions,
    refusal: null,
    flags: computeFlags(raw, assessment.risk, claims),
    override_claims_ignored: claims,
  });
}

/** Routes free-form operator text. */
export function routeText(text: string): RouteDecision {
  return build('unknown', text);
}

function controlDecision(intent: Intent, risk: RiskLevel): RouteDecision {
  const routing = INTENT_ROUTING[intent];
  return Object.freeze({
    intent,
    project: null,
    risk,
    worker: routing.worker,
    model_alias: routing.model_alias,
    estimated_budget_usd: routing.budget,
    requires_approval: false,
    approval_actions: Object.freeze([]),
    refusal: null,
    flags: Object.freeze([]),
    override_claims_ignored: Object.freeze([]),
  });
}

/**
 * Routes a parsed command. Control commands (`/approve`, `/reject`, `/cancel`,
 * `/status`, ...) are NEVER subjected to text-based risk escalation: their
 * arguments are ids and reasons, not goals. Only
 * `/research|content|code|email|automate <goal>` carry free text into
 * classification. This is what stops `/reject abc123 because deploy to prod`
 * from being re-gated as a deployment.
 */
export function routeCommand(parsed: ParsedCommand): RouteDecision {
  if (parsed.kind === 'goal') {
    return build(parsed.command as Intent, parsed.goal);
  }
  if (parsed.kind === 'simple') {
    const intent = SIMPLE_COMMAND_INTENT[parsed.command] ?? 'status';
    return controlDecision(intent, intent === 'admin' ? 'medium' : 'low');
  }
  if (parsed.kind === 'id') {
    const intent: Intent = parsed.command === 'task' ? 'status' : 'admin';
    return controlDecision(intent, parsed.command === 'task' ? 'low' : 'medium');
  }
  return controlDecision('admin', 'low');
}

export interface RoutedMessage {
  readonly parse: ParseResult;
  readonly decision: RouteDecision;
}

/** Parse-then-route entry point used by the webhook handler. */
export function route(text: string, botUsername?: string): RoutedMessage {
  const parse = parseCommand(text, botUsername === undefined ? {} : { botUsername });
  if (parse.ok) return Object.freeze({ parse, decision: routeCommand(parse) });
  if (parse.code === 'not_a_command') {
    return Object.freeze({ parse, decision: routeText(text) });
  }
  return Object.freeze({ parse, decision: controlDecision('unknown', 'low') });
}
