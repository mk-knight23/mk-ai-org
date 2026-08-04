/**
 * Structural checks: does this file describe a workflow n8n could actually run?
 * Shape, unique identity, resolvable wiring, reachability, trigger identity and
 * timezone declaration.
 *
 * Node v26 native TypeScript: erasable syntax only, zero npm dependencies.
 */

import type { Finding, WorkflowSpec } from './workflow-specs.ts';
import { EXPECTED_TIMEZONE, finding } from './workflow-specs.ts';
import type { N8nWorkflow } from './workflow-graph.ts';
import {
  adjacencyOf,
  edgesOf,
  isPlainObject,
  reachableFromAll,
  stringsIn,
  triggerKindOf,
  triggerNodes,
} from './workflow-graph.ts';

export function checkStructure(raw: unknown): Finding[] {
  const out: Finding[] = [];
  if (!isPlainObject(raw)) {
    out.push(finding('structure', 'P0', 'workflow is not a JSON object'));
    return out;
  }
  if (typeof raw.name !== 'string' || raw.name === '') {
    out.push(finding('structure', 'P0', 'workflow.name is missing or empty'));
  }
  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) {
    out.push(finding('structure', 'P0', 'workflow.nodes must be a non-empty array'));
    return out;
  }
  if (!isPlainObject(raw.connections)) {
    out.push(finding('structure', 'P0', 'workflow.connections must be an object'));
    return out;
  }
  raw.nodes.forEach((node: unknown, index: number) => {
    if (!isPlainObject(node)) {
      out.push(finding('structure', 'P0', 'nodes[' + String(index) + '] is not an object'));
      return;
    }
    const label = typeof node.name === 'string' ? node.name : 'nodes[' + String(index) + ']';
    if (typeof node.id !== 'string' || node.id === '') {
      out.push(finding('structure', 'P0', 'node id is missing or not a string', label));
    }
    if (typeof node.name !== 'string' || node.name === '') {
      out.push(finding('structure', 'P0', 'node name is missing or not a string', label));
    }
    if (typeof node.type !== 'string' || node.type === '') {
      out.push(finding('structure', 'P0', 'node type is missing or not a string', label));
    }
    if (typeof node.typeVersion !== 'number') {
      out.push(finding('structure', 'P0', 'node typeVersion is missing or not a number', label));
    }
    if (!Array.isArray(node.position) || node.position.length !== 2) {
      out.push(finding('structure', 'P0', 'node position must be a two-number array', label));
    }
    if (!isPlainObject(node.parameters)) {
      out.push(finding('structure', 'P0', 'node parameters must be an object', label));
    }
  });
  return out;
}

export function checkUniqueNodeIds(wf: N8nWorkflow): Finding[] {
  const seen = new Map<string, number>();
  for (const node of wf.nodes) {
    const id = String(node.id);
    seen.set(id, (seen.get(id) ?? 0) + 1);
  }
  const out: Finding[] = [];
  for (const [id, count] of seen) {
    if (count > 1) {
      out.push(finding('unique-node-ids', 'P0', 'node id "' + id + '" is used ' + String(count) + ' times'));
    }
  }
  return out;
}

export function checkUniqueNodeNames(wf: N8nWorkflow): Finding[] {
  const seen = new Map<string, number>();
  for (const node of wf.nodes) {
    const name = String(node.name);
    seen.set(name, (seen.get(name) ?? 0) + 1);
  }
  const out: Finding[] = [];
  for (const [name, count] of seen) {
    if (count > 1) {
      out.push(
        finding(
          'unique-node-names',
          'P0',
          'node name "' + name + '" is used ' + String(count) + ' times; n8n connections are keyed by name',
        ),
      );
    }
  }
  return out;
}

export function checkConnectionsResolve(wf: N8nWorkflow): Finding[] {
  const names = new Set(wf.nodes.map((n) => String(n.name)));
  const out: Finding[] = [];
  for (const edge of edgesOf(wf)) {
    if (!names.has(edge.from)) {
      out.push(finding('connections-resolve', 'P0', 'connections source "' + edge.from + '" is not a node'));
    }
    if (!names.has(edge.to)) {
      out.push(
        finding('connections-resolve', 'P0', 'connection from "' + edge.from + '" targets missing node "' + edge.to + '"'),
      );
    }
  }
  return out;
}

export function checkNoOrphanNodes(wf: N8nWorkflow): Finding[] {
  const triggers = triggerNodes(wf).map((n) => String(n.name));
  if (triggers.length === 0) return [];
  const reached = reachableFromAll(adjacencyOf(wf), triggers);
  const out: Finding[] = [];
  for (const node of wf.nodes) {
    const name = String(node.name);
    if (!reached.has(name)) {
      out.push(finding('no-orphan-nodes', 'P0', 'node is unreachable from any trigger', name));
    }
  }
  return out;
}

export function checkSingleTriggerOfExpectedKind(wf: N8nWorkflow, spec: WorkflowSpec): Finding[] {
  const triggers = triggerNodes(wf);
  const out: Finding[] = [];
  if (triggers.length === 0) {
    out.push(finding('trigger', 'P0', 'workflow has no trigger node'));
    return out;
  }
  if (triggers.length > 1) {
    out.push(
      finding(
        'trigger',
        'P0',
        'workflow has ' + String(triggers.length) + ' triggers (' + triggers.map((n) => String(n.name)).join(', ') + '); exactly one is required',
      ),
    );
  }
  for (const trigger of triggers) {
    const kind = triggerKindOf(trigger);
    if (kind !== spec.triggerKind) {
      out.push(
        finding(
          'trigger',
          'P0',
          'trigger kind "' + kind + '" (type ' + String(trigger.type) + ') does not match the declared intent "' + spec.triggerKind + '"',
          String(trigger.name),
        ),
      );
    }
  }
  return out;
}

export function checkScheduleTimezone(wf: N8nWorkflow, spec: WorkflowSpec): Finding[] {
  const out: Finding[] = [];
  const settings = isPlainObject(wf.settings) ? wf.settings : {};
  const timezone = settings.timezone;
  if (typeof timezone !== 'string' || !timezone.includes('/')) {
    out.push(
      finding(
        'schedule-timezone',
        'P0',
        'settings.timezone must be an IANA zone; n8n evaluates cron in the workflow timezone, so an undeclared zone means the run time is whatever the host happens to be set to',
      ),
    );
  } else if (timezone !== EXPECTED_TIMEZONE) {
    out.push(
      finding('schedule-timezone', 'P0', 'settings.timezone is "' + timezone + '", expected "' + EXPECTED_TIMEZONE + '"'),
    );
  }
  if (spec.triggerKind !== 'schedule') return out;
  for (const trigger of triggerNodes(wf)) {
    if (triggerKindOf(trigger) !== 'schedule') continue;
    const declared = stringsIn(trigger.parameters).join(' ');
    const hasCron = /\S+\s+\S+\s+\S+\s+\S+\s+\S+/.test(declared);
    const hasInterval = /\b(seconds|minutes|hours|days|weeks|months)\b/i.test(declared);
    if (!hasCron && !hasInterval) {
      out.push(
        finding('schedule-timezone', 'P0', 'schedule trigger declares neither a cron expression nor an interval', String(trigger.name)),
      );
    }
  }
  return out;
}


export function checkNoPinnedData(wf: N8nWorkflow): Finding[] {
  const pinData = wf.pinData;
  if (pinData === undefined || pinData === null) return [];
  if (isPlainObject(pinData) && Object.keys(pinData).length === 0) return [];
  return [
    finding('no-pinned-data', 'P1', 'pinData is not empty; imported workflows would run against frozen sample data instead of live input'),
  ];
}

