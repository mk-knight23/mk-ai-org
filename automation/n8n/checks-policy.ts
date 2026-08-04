/**
 * Policy checks: is this workflow allowed to run in the MK AI Organization?
 * Shared-secret enforcement, no literal secrets, provider policy, gateway-only model
 * access, approval-gate dominance, idempotency dominance, frozen-contract literals and
 * execution-data retention.
 *
 * The two dominance checks are proved by deleting the gate nodes from the connection
 * graph and asking whether the guarded node is still reachable from a trigger. They do
 * not rely on node order, position or name matching.
 *
 * Node v26 native TypeScript: erasable syntax only, zero npm dependencies.
 */

import { MODEL_ALIASES, findProhibitedMatches } from '../../packages/contracts/models.ts';
import type { Finding, WorkflowSpec } from './workflow-specs.ts';
import {
  DIRECT_PROVIDER_HOSTS,
  GATEWAY_URL_MARKERS,
  SECRET_KEY_RE,
  SECRET_VALUE_SHAPES,
  TAG_APPROVAL_GATE,
  TAG_IDEMPOTENCY_GUARD,
  TAG_SECRET_VERIFY,
  finding,
} from './workflow-specs.ts';
import type { N8nWorkflow } from './workflow-graph.ts';
import {
  adjacencyOf,
  gatesDominate,
  httpUrlOf,
  isMutatingNode,
  isPlainObject,
  isSideEffectNode,
  modelIdsOf,
  namedValues,
  reachableFromAll,
  stringsIn,
  taggedNames,
  triggerNodes,
} from './workflow-graph.ts';

export function checkWebhookSecretVerification(wf: N8nWorkflow): Finding[] {
  const out: Finding[] = [];
  const adj = adjacencyOf(wf);
  const verifiers = taggedNames(wf, TAG_SECRET_VERIFY);
  for (const node of wf.nodes) {
    if (node.type !== 'n8n-nodes-base.webhook') continue;
    const name = String(node.name);
    const params = isPlainObject(node.parameters) ? node.parameters : {};
    if (params.authentication !== 'headerAuth') {
      out.push(
        finding('webhook-secret', 'P0', 'webhook does not require header authentication (parameters.authentication must be "headerAuth")', name),
      );
    }
    const credentials = isPlainObject(node.credentials) ? node.credentials : {};
    if (!isPlainObject(credentials.httpHeaderAuth)) {
      out.push(finding('webhook-secret', 'P0', 'webhook has no httpHeaderAuth credential reference', name));
    }
    if (verifiers.size === 0) {
      out.push(finding('webhook-secret', 'P0', 'no node tagged ' + TAG_SECRET_VERIFY + ' exists downstream of the webhook', name));
      continue;
    }
    const escaping = new Set<string>();
    for (const reached of reachableFromAll(adj, [name])) {
      if (reached === name) continue;
      if (!verifiers.has(reached)) escaping.add(reached);
    }
    const bypass: string[] = [];
    for (const target of escaping) {
      if (!gatesDominate(adj, [name], verifiers, target)) bypass.push(target);
    }
    if (bypass.length > 0) {
      out.push(
        finding(
          'webhook-secret',
          'P0',
          'these nodes are reachable from the webhook without passing a ' + TAG_SECRET_VERIFY + ' node: ' + bypass.sort().join(', '),
          name,
        ),
      );
    }
    let comparesSecret = false;
    for (const verifier of verifiers) {
      const target = wf.nodes.find((n) => String(n.name) === verifier);
      if (target === undefined) continue;
      const text = stringsIn(target.parameters).join(' ');
      if (text.includes('$env.') && /secret/i.test(text)) comparesSecret = true;
    }
    if (!comparesSecret) {
      out.push(
        finding('webhook-secret', 'P0', 'the ' + TAG_SECRET_VERIFY + ' node does not compare a request header against a shared secret from $env', name),
      );
    }
  }
  return out;
}

export function checkNoLiteralSecrets(wf: N8nWorkflow): Finding[] {
  const out: Finding[] = [];
  const isReference = (value: string): boolean =>
    value === '' || value.startsWith('=') || value.includes('{{') || value.includes('$env.');
  for (const node of wf.nodes) {
    const name = String(node.name);
    const scope: Record<string, unknown> = {
      parameters: node.parameters,
      credentials: node.credentials,
    };
    for (const pair of namedValues(scope, 'node')) {
      if (SECRET_KEY_RE.test(pair.key) && !isReference(pair.value) && pair.value.length >= 8) {
        out.push(
          finding('no-literal-secrets', 'P0', 'key "' + pair.key + '" holds a literal value instead of a credential reference or $env expression', name),
        );
      }
    }
    for (const text of stringsIn(scope)) {
      for (const shape of SECRET_VALUE_SHAPES) {
        if (shape.re.test(text)) {
          out.push(
            finding('no-literal-secrets', 'P0', 'value matches the ' + shape.name + ' pattern, which is what a leaked credential looks like', name),
          );
        }
      }
    }
  }
  return out;
}

export function checkNoProhibitedProviders(wf: N8nWorkflow): Finding[] {
  const hits = findProhibitedMatches(JSON.stringify(wf));
  if (hits.length === 0) return [];
  return [
    finding(
      'prohibited-providers',
      'P0',
      'workflow contains prohibited provider markers: ' + hits.join(', ') + ' (packages/contracts/models.ts is the authority)',
    ),
  ];
}

export function checkModelCallsUseAliases(wf: N8nWorkflow): Finding[] {
  const out: Finding[] = [];
  const aliases: readonly string[] = MODEL_ALIASES;
  for (const node of wf.nodes) {
    const name = String(node.name);
    const models = modelIdsOf(node);
    if (models.length === 0) continue;
    for (const model of models) {
      if (!aliases.includes(model)) {
        out.push(
          finding('model-aliases', 'P0', 'model "' + model + '" is not one of MODEL_ALIASES; applications must call aliases, never a raw model id', name),
        );
      }
    }
    if (node.type !== 'n8n-nodes-base.httpRequest') continue;
    const url = httpUrlOf(node);
    if (!GATEWAY_URL_MARKERS.some((marker) => url.includes(marker))) {
      out.push(
        finding('model-aliases', 'P0', 'model call targets "' + url + '" instead of the LiteLLM gateway (' + GATEWAY_URL_MARKERS.join(' or ') + ')', name),
      );
    }
  }
  return out;
}

export function checkNoDirectProviderHostnames(wf: N8nWorkflow): Finding[] {
  const out: Finding[] = [];
  const serialized = JSON.stringify(wf).toLowerCase();
  for (const host of DIRECT_PROVIDER_HOSTS) {
    if (serialized.includes(host)) {
      out.push(
        finding('gateway-only', 'P0', 'workflow references provider host "' + host + '" directly; every model call must go through the LiteLLM gateway'),
      );
    }
  }
  return out;
}

export function checkApprovalGateDominatesSideEffects(wf: N8nWorkflow): Finding[] {
  const out: Finding[] = [];
  const sideEffects = wf.nodes.filter(isSideEffectNode);
  if (sideEffects.length === 0) return out;
  const adj = adjacencyOf(wf);
  const starts = triggerNodes(wf).map((n) => String(n.name));
  const gates = taggedNames(wf, TAG_APPROVAL_GATE);
  for (const node of sideEffects) {
    const name = String(node.name);
    if (gates.size === 0) {
      out.push(
        finding('approval-gate', 'P0', 'side-effect node exists but the workflow has no node tagged ' + TAG_APPROVAL_GATE, name),
      );
      continue;
    }
    if (!gatesDominate(adj, starts, gates, name)) {
      out.push(
        finding('approval-gate', 'P0', 'side-effect node is reachable from a trigger without passing an ' + TAG_APPROVAL_GATE + ' node', name),
      );
    }
  }
  return out;
}

export function checkIdempotencyGuardDominatesMutations(wf: N8nWorkflow, spec: WorkflowSpec): Finding[] {
  const out: Finding[] = [];
  const guards = taggedNames(wf, TAG_IDEMPOTENCY_GUARD);
  if (!spec.requiresIdempotencyGuard) {
    return out;
  }
  if (guards.size === 0) {
    out.push(
      finding('idempotency-guard', 'P0', 'workflow is declared to need an idempotency check but has no node tagged ' + TAG_IDEMPOTENCY_GUARD),
    );
    return out;
  }
  const adj = adjacencyOf(wf);
  const starts = triggerNodes(wf).map((n) => String(n.name));
  for (const node of wf.nodes) {
    const name = String(node.name);
    if (guards.has(name)) continue;
    if (!isMutatingNode(node)) continue;
    if (!gatesDominate(adj, starts, guards, name)) {
      out.push(
        finding('idempotency-guard', 'P0', 'state-changing node is reachable from the trigger without passing the idempotency guard, so a replayed event would repeat this side effect', name),
      );
    }
  }
  return out;
}

export function checkContractLiterals(wf: N8nWorkflow, spec: WorkflowSpec): Finding[] {
  if (spec.requiredContractLiterals.length === 0) return [];
  // Only executable parameters count. A note that mentions the right number while the
  // code uses a different one would otherwise satisfy this check.
  const serialized = wf.nodes.flatMap((node) => stringsIn(node.parameters)).join('\n');
  const out: Finding[] = [];
  for (const literal of spec.requiredContractLiterals) {
    if (!serialized.includes(literal)) {
      out.push(
        finding('contract-literals', 'P0', 'workflow does not contain the required contract literal "' + literal + '"'),
      );
    }
  }
  return out;
}

export function checkExecutionDataRetention(wf: N8nWorkflow, spec: WorkflowSpec): Finding[] {
  if (!spec.mustNotPersistExecutionData) return [];
  const settings = isPlainObject(wf.settings) ? wf.settings : {};
  const out: Finding[] = [];
  for (const key of ['saveDataSuccessExecution', 'saveDataErrorExecution']) {
    if (settings[key] !== 'none') {
      out.push(
        finding('execution-retention', 'P0', 'this workflow mints a one-time token, so settings.' + key + ' must be "none" (found ' + JSON.stringify(settings[key]) + ')'),
      );
    }
  }
  if (settings.saveExecutionProgress === true) {
    out.push(
      finding('execution-retention', 'P0', 'settings.saveExecutionProgress must be false for a workflow that handles a raw token'),
    );
  }
  return out;
}

