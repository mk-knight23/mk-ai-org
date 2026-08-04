/**
 * Minimal block-style YAML writer. Exists because this package has zero npm
 * dependencies by policy, and because a hand-rolled emitter cannot be tricked
 * into serialising something we did not intend (such as a resolved secret).
 *
 * Supported: nested maps, sequences, strings, finite numbers, booleans, null.
 * Not supported: anchors, tags, multi-line scalars, flow collections. If you need
 * those, the config has outgrown this file.
 *
 * Comment convention: any map key beginning with '#' renders as a comment line
 * and its key is discarded, so use '#1', '#2', ... to keep keys unique.
 */

export type YamlScalar = string | number | boolean | null;
export type YamlValue = YamlScalar | readonly YamlValue[] | YamlMap;
export interface YamlMap {
  readonly [key: string]: YamlValue;
}

const PLAIN_SAFE = /^[A-Za-z_][A-Za-z0-9_.\-/]*$/;
const RESERVED = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off', '~']);
const INDENT = '  ';

function isScalar(value: YamlValue): value is YamlScalar {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  );
}

function emitScalar(value: YamlScalar): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`yaml-emit: refusing to serialise non-finite number ${String(value)}`);
    }
    return String(value);
  }
  if (PLAIN_SAFE.test(value) && !RESERVED.has(value.toLowerCase())) return value;
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
}

function emitKey(key: string): string {
  if (PLAIN_SAFE.test(key)) return key;
  return `"${key.replace(/"/g, '\\"')}"`;
}

function emitMapLines(map: YamlMap, depth: number): string[] {
  const pad = INDENT.repeat(depth);
  const lines: string[] = [];
  for (const [key, value] of Object.entries(map)) {
    if (key.startsWith('#')) {
      const text = value === null || value === '' ? '' : ` ${String(value)}`;
      lines.push(`${pad}#${text}`);
      continue;
    }
    if (isScalar(value)) {
      lines.push(`${pad}${emitKey(key)}: ${emitScalar(value)}`);
      continue;
    }
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${pad}${emitKey(key)}: []`);
        continue;
      }
      lines.push(`${pad}${emitKey(key)}:`);
      lines.push(...emitSeqLines(value, depth + 1));
      continue;
    }
    const nested = value as YamlMap;
    if (Object.keys(nested).length === 0) {
      lines.push(`${pad}${emitKey(key)}: {}`);
      continue;
    }
    lines.push(`${pad}${emitKey(key)}:`);
    lines.push(...emitMapLines(nested, depth + 1));
  }
  return lines;
}

function emitSeqLines(seq: readonly YamlValue[], depth: number): string[] {
  const pad = INDENT.repeat(depth);
  const lines: string[] = [];
  for (const item of seq) {
    if (isScalar(item)) {
      lines.push(`${pad}- ${emitScalar(item)}`);
      continue;
    }
    if (Array.isArray(item)) {
      lines.push(`${pad}-`);
      lines.push(...emitSeqLines(item, depth + 1));
      continue;
    }
    const sub = emitMapLines(item as YamlMap, depth + 1);
    if (sub.length === 0) {
      lines.push(`${pad}- {}`);
      continue;
    }
    if (sub[0].trimStart().startsWith('#')) {
      throw new TypeError('yaml-emit: a sequence item may not begin with a comment key');
    }
    lines.push(`${pad}- ${sub[0].slice(INDENT.repeat(depth + 1).length)}`);
    lines.push(...sub.slice(1));
  }
  return lines;
}

export function emitYaml(root: YamlMap): string {
  return `${emitMapLines(root, 0).join('\n')}\n`;
}

/**
 * Pulls every `model_name:` value out of emitted YAML. Used to prove the
 * generated document really contains the aliases the router table declared,
 * rather than trusting the in-memory object we just serialised.
 */
export function extractModelNames(yaml: string): string[] {
  const names: string[] = [];
  for (const rawLine of yaml.split('\n')) {
    const match = /^\s*-?\s*model_name:\s*(.+?)\s*$/.exec(rawLine);
    if (!match) continue;
    names.push(match[1].replace(/^"(.*)"$/, '$1'));
  }
  return names;
}

/** Every `key: value` pair in emitted YAML, values unquoted. Order preserved. */
export function extractPairs(yaml: string): ReadonlyArray<readonly [string, string]> {
  const pairs: Array<readonly [string, string]> = [];
  for (const rawLine of yaml.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const match = /^-?\s*([A-Za-z_][A-Za-z0-9_.\-/]*|"[^"]+"):\s*(.*)$/.exec(line);
    if (!match) continue;
    const value = match[2].trim();
    if (value.length === 0) continue;
    pairs.push([match[1].replace(/^"(.*)"$/, '$1'), value.replace(/^"(.*)"$/, '$1')]);
  }
  return pairs;
}
