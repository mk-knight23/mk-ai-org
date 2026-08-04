/**
 * Structural model of an n8n workflow export, plus the graph walks the validator
 * needs (reachability and dominance). No npm dependencies; stdlib only.
 *
 * Node v26 native TypeScript: erasable syntax only.
 */

export interface N8nConnectionTarget {
  node: string;
  type: string;
  index: number;
}

export interface N8nNode {
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  position: number[];
  parameters: Record<string, unknown>;
  notes?: string;
  credentials?: Record<string, unknown>;
  onError?: string;
  disabled?: boolean;
}

export interface N8nWorkflow {
  name: string;
  nodes: N8nNode[];
  connections: Record<string, Record<string, (N8nConnectionTarget[] | null)[]>>;
  settings?: Record<string, unknown>;
  staticData?: unknown;
  pinData?: unknown;
}

export type TriggerKind = 'webhook' | 'schedule' | 'other';

export const WEBHOOK_TRIGGER_TYPES: readonly string[] = ['n8n-nodes-base.webhook'];

export const SCHEDULE_TRIGGER_TYPES: readonly string[] = [
  'n8n-nodes-base.scheduleTrigger',
  'n8n-nodes-base.cron',
  'n8n-nodes-base.interval',
];

/**
 * Node types whose execution has an effect outside this system that cannot be
 * undone by rolling back a database transaction. Anything here needs an approval
 * gate on every path that reaches it.
 * Telegram is deliberately NOT here: messaging the owner's own chat is not one of
 * ACTIONS_REQUIRING_APPROVAL in packages/contracts/approval.ts.
 */
export const SIDE_EFFECT_NODE_TYPES: readonly string[] = [
  'n8n-nodes-base.emailSend',
  'n8n-nodes-base.gmail',
  'n8n-nodes-base.microsoftOutlook',
  'n8n-nodes-base.executeCommand',
  'n8n-nodes-base.ssh',
  'n8n-nodes-base.ftp',
  'n8n-nodes-base.awsS3',
  'n8n-nodes-base.github',
];

/** URL path fragments that make an outbound HTTP call a governed side effect. */
export const SIDE_EFFECT_URL_FRAGMENTS: readonly string[] = [
  '/send',
  '/publish',
  '/deploy',
  '/outbound',
  '/merge',
  '/purchase',
  '/payment',
];

export const MUTATING_HTTP_METHODS: readonly string[] = ['POST', 'PUT', 'PATCH', 'DELETE'];

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isTriggerNode(node: N8nNode): boolean {
  return triggerKindOf(node) !== 'other';
}

export function triggerKindOf(node: N8nNode): TriggerKind {
  const type = String(node.type);
  if (WEBHOOK_TRIGGER_TYPES.includes(type)) return 'webhook';
  if (SCHEDULE_TRIGGER_TYPES.includes(type)) return 'schedule';
  // Any other node whose type name ends in "Trigger" is still a trigger, but not
  // one of the two kinds this repo's workflows are allowed to declare.
  if (/Trigger$/.test(type)) return 'other';
  return 'other';
}

/** True for any node n8n starts an execution from, including trigger kinds we reject. */
export function looksLikeTrigger(node: N8nNode): boolean {
  const type = String(node.type);
  return (
    WEBHOOK_TRIGGER_TYPES.includes(type) ||
    SCHEDULE_TRIGGER_TYPES.includes(type) ||
    /Trigger$/.test(type)
  );
}

export function triggerNodes(wf: N8nWorkflow): N8nNode[] {
  return wf.nodes.filter(looksLikeTrigger);
}

export function nodeByName(wf: N8nWorkflow): Map<string, N8nNode> {
  const map = new Map<string, N8nNode>();
  for (const n of wf.nodes) map.set(String(n.name), n);
  return map;
}

export interface Edge {
  from: string;
  to: string;
  output: string;
  index: number;
}

export function edgesOf(wf: N8nWorkflow): Edge[] {
  const edges: Edge[] = [];
  if (!isPlainObject(wf.connections)) return edges;
  for (const [from, outputs] of Object.entries(wf.connections)) {
    if (!isPlainObject(outputs)) continue;
    for (const [output, branches] of Object.entries(outputs)) {
      if (!Array.isArray(branches)) continue;
      branches.forEach((branch, index) => {
        if (!Array.isArray(branch)) return;
        for (const target of branch) {
          if (!isPlainObject(target) || typeof target.node !== 'string') continue;
          edges.push({ from, to: target.node, output, index });
        }
      });
    }
  }
  return edges;
}

export function adjacencyOf(wf: N8nWorkflow): Map<string, string[]> {
  const adj = new Map<string, string[]>();
  for (const edge of edgesOf(wf)) {
    const list = adj.get(edge.from);
    if (list === undefined) adj.set(edge.from, [edge.to]);
    else if (!list.includes(edge.to)) list.push(edge.to);
  }
  return adj;
}

/**
 * Nodes reachable from `start`, never traversing THROUGH a blocked node.
 * A blocked node that is itself an immediate successor is included in the result
 * but its own successors are not explored. `start` is not included.
 */
export function reachable(
  adj: Map<string, string[]>,
  start: string,
  blocked: ReadonlySet<string>,
): Set<string> {
  const seen = new Set<string>();
  const stack: string[] = [start];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    const next = adj.get(current);
    if (next === undefined) continue;
    for (const candidate of next) {
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      if (blocked.has(candidate)) continue;
      stack.push(candidate);
    }
  }
  return seen;
}

export function reachableFromAll(adj: Map<string, string[]>, starts: readonly string[]): Set<string> {
  const seen = new Set<string>();
  for (const start of starts) {
    seen.add(start);
    for (const node of reachable(adj, start, new Set<string>())) seen.add(node);
  }
  return seen;
}

/**
 * True when every path from any node in `starts` to `target` passes through at
 * least one node in `gates`. Proven by deleting the gates and asking whether the
 * target is still reachable — not by inspecting node order or names.
 */
export function gatesDominate(
  adj: Map<string, string[]>,
  starts: readonly string[],
  gates: ReadonlySet<string>,
  target: string,
): boolean {
  if (gates.has(target)) return true;
  for (const start of starts) {
    if (start === target) return false;
    if (reachable(adj, start, gates).has(target)) return false;
  }
  return true;
}

/** Machine-readable convention: policy roles are declared in the node's n8n note. */
export function hasTag(node: N8nNode, tag: string): boolean {
  return typeof node.notes === 'string' && node.notes.includes(tag);
}

export function taggedNames(wf: N8nWorkflow, tag: string): Set<string> {
  const names = new Set<string>();
  for (const node of wf.nodes) if (hasTag(node, tag)) names.add(String(node.name));
  return names;
}

/** Every string value anywhere inside `value`. */
export function stringsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) stringsIn(item, out);
  } else if (isPlainObject(value)) {
    for (const item of Object.values(value)) stringsIn(item, out);
  }
  return out;
}

export interface NamedValue {
  key: string;
  value: string;
}

/**
 * Key/value pairs for secret scanning. Includes n8n's `{ name, value }` parameter
 * shape so that a header called "Authorization" is checked against its own value.
 */
export function namedValues(value: unknown, key: string, out: NamedValue[] = []): NamedValue[] {
  if (typeof value === 'string') {
    out.push({ key, value });
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) namedValues(item, key, out);
    return out;
  }
  if (isPlainObject(value)) {
    if (typeof value.name === 'string' && typeof value.value === 'string') {
      out.push({ key: value.name, value: value.value });
    }
    for (const [childKey, childValue] of Object.entries(value)) {
      namedValues(childValue, childKey, out);
    }
  }
  return out;
}

export function httpMethodOf(node: N8nNode): string {
  const method = isPlainObject(node.parameters) ? node.parameters.method : undefined;
  if (typeof method === 'string' && method !== '') return method.toUpperCase();
  return node.type === 'n8n-nodes-base.httpRequest' ? 'GET' : '';
}

export function httpUrlOf(node: N8nNode): string {
  const url = isPlainObject(node.parameters) ? node.parameters.url : undefined;
  return typeof url === 'string' ? url : '';
}

export function sqlOf(node: N8nNode): string {
  if (!isPlainObject(node.parameters)) return '';
  const query = node.parameters.query;
  return typeof query === 'string' ? query : '';
}

/** Writes state: a DML statement, or an HTTP call with a mutating method. */
export function isMutatingNode(node: N8nNode): boolean {
  if (node.type === 'n8n-nodes-base.postgres') {
    return /\b(insert|update|delete|truncate|drop|alter)\b/i.test(sqlOf(node));
  }
  if (node.type === 'n8n-nodes-base.httpRequest') {
    return MUTATING_HTTP_METHODS.includes(httpMethodOf(node));
  }
  return isSideEffectNode(node);
}

export function isSideEffectNode(node: N8nNode): boolean {
  if (SIDE_EFFECT_NODE_TYPES.includes(String(node.type))) return true;
  if (node.type === 'n8n-nodes-base.httpRequest' && MUTATING_HTTP_METHODS.includes(httpMethodOf(node))) {
    const url = httpUrlOf(node).toLowerCase();
    return SIDE_EFFECT_URL_FRAGMENTS.some((fragment) => url.includes(fragment));
  }
  return false;
}

/** Model ids configured on a node, from a JSON body or a named body parameter. */
export function modelIdsOf(node: N8nNode): string[] {
  const ids: string[] = [];
  for (const text of stringsIn(node.parameters)) {
    const matches = text.matchAll(/"model"\s*:\s*"([^"]+)"/g);
    for (const match of matches) ids.push(match[1]);
  }
  for (const pair of namedValues(node.parameters, 'parameters')) {
    if (pair.key === 'model') ids.push(pair.value);
  }
  return ids;
}
