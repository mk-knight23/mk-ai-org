/**
 * D8 — provider-agnostic evaluation harness.
 *
 * Runs the seven fixtures in eval-tasks.ts against any client that implements
 * EvalClient, grades every answer deterministically, and reports.
 *
 * HONESTY RULES BAKED IN
 *  - Latency is whatever the client reports. The harness never synthesises one.
 *  - When no provider credential is present, runSuiteOrBlock returns a BLOCKED
 *    report with an empty result set. It does not emit zeros, estimates, or
 *    "expected" scores for a run that never happened.
 *  - A blocked report can never be formatted as though it passed.
 */

import type { ModelAlias } from '../contracts/models.ts';
import type { EvalTask, EvalTaskType } from './eval-tasks.ts';
import { EVAL_TASKS } from './eval-tasks.ts';
import { grade } from './eval-graders.ts';
import { requiredKeyEnvNames } from './provider-registry.ts';
import { primaryModelFor } from './alias-routes.ts';

export interface EvalRequest {
  /** Alias or deployment name the client should call. Never a raw vendor id here. */
  readonly model: string;
  readonly prompt: string;
  readonly max_output_tokens: number;
}

export interface EvalResponse {
  readonly text: string;
  /** Measured by the client. The harness does not invent this. */
  readonly latency_ms: number;
}

export interface EvalClient {
  readonly name: string;
  complete(request: EvalRequest): Promise<EvalResponse>;
}

export interface TaskResult {
  readonly task_id: string;
  readonly type: EvalTaskType;
  readonly alias: ModelAlias;
  readonly resolved_model: string;
  readonly pass: boolean;
  readonly score: number;
  readonly detail: string;
  readonly latency_ms: number | null;
  readonly error: string | null;
}

export type ReportStatus = 'completed' | 'blocked';

export interface EvalReport {
  readonly status: ReportStatus;
  readonly client: string;
  readonly ran_at: string;
  /** Provider key env var NAMES that were absent. Names only, never values. */
  readonly missing_key_env: readonly string[];
  readonly results: readonly TaskResult[];
  readonly passed: number;
  readonly failed: number;
  readonly errored: number;
  readonly blocked_reason: string | null;
}

/** Env var NAMES that hold a hosted provider credential. Local Ollama needs none. */
export function hostedKeyEnvNames(): readonly string[] {
  return requiredKeyEnvNames().filter((name) => name.endsWith('_API_KEY'));
}

/** Which hosted provider key NAMES are absent from the given environment. */
export function missingKeyEnvNames(
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly string[] {
  return hostedKeyEnvNames().filter((name) => {
    const value = env[name];
    return value === undefined || value.trim().length === 0;
  });
}

export function credentialsAvailable(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return missingKeyEnvNames(env).length < hostedKeyEnvNames().length;
}

function blockedReport(client: string, missing: readonly string[]): EvalReport {
  return Object.freeze({
    status: 'blocked',
    client,
    ran_at: new Date().toISOString(),
    missing_key_env: Object.freeze([...missing]),
    results: Object.freeze([]),
    passed: 0,
    failed: 0,
    errored: 0,
    blocked_reason:
      'no provider credentials are present in the environment, so no request was sent and nothing was measured',
  });
}

async function runOne(client: EvalClient, task: EvalTask): Promise<TaskResult> {
  const resolvedModel = primaryModelFor(task.alias);
  const base = {
    task_id: task.id,
    type: task.type,
    alias: task.alias,
    resolved_model: resolvedModel,
  };
  try {
    const response = await client.complete({
      model: task.alias,
      prompt: task.prompt,
      max_output_tokens: task.max_output_tokens,
    });
    const outcome = grade(task.grader, response.text);
    return Object.freeze({
      ...base,
      pass: outcome.pass,
      score: outcome.score,
      detail: outcome.detail,
      latency_ms: response.latency_ms,
      error: null,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return Object.freeze({
      ...base,
      pass: false,
      score: 0,
      detail: 'task errored before it could be graded',
      latency_ms: null,
      error: message,
    });
  }
}

export interface RunOptions {
  /** Subset of tasks to run. Defaults to all seven. */
  readonly tasks?: readonly EvalTask[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Runs the suite against a client that the caller has already decided is usable.
 * Use this directly with a fake client in tests. For real providers prefer
 * runSuiteOrBlock, which refuses to run without credentials.
 */
export async function runSuite(client: EvalClient, options: RunOptions = {}): Promise<EvalReport> {
  const tasks = options.tasks ?? EVAL_TASKS;
  const results: TaskResult[] = [];
  for (const task of tasks) {
    results.push(await runOne(client, task));
  }
  return Object.freeze({
    status: 'completed',
    client: client.name,
    ran_at: new Date().toISOString(),
    missing_key_env: Object.freeze([...missingKeyEnvNames(options.env ?? process.env)]),
    results: Object.freeze(results),
    passed: results.filter((r) => r.pass).length,
    failed: results.filter((r) => !r.pass && r.error === null).length,
    errored: results.filter((r) => r.error !== null).length,
    blocked_reason: null,
  });
}

/**
 * Credential-gated entry point for real providers. The client is built lazily so
 * that no connection is attempted when the run is going to be blocked anyway.
 */
export async function runSuiteOrBlock(
  makeClient: () => EvalClient,
  options: RunOptions = {},
): Promise<EvalReport> {
  const env = options.env ?? process.env;
  const missing = missingKeyEnvNames(env);
  if (!credentialsAvailable(env)) {
    return blockedReport('none (not constructed)', missing);
  }
  return runSuite(makeClient(), options);
}

export function formatEvalReport(report: EvalReport): string {
  const lines: string[] = [];
  if (report.status === 'blocked') {
    lines.push('BLOCKED: no credentials');
    lines.push(`reason: ${report.blocked_reason ?? 'unknown'}`);
    lines.push(`missing env var NAMES: ${report.missing_key_env.join(', ') || 'none'}`);
    lines.push('no request was sent, no latency was measured, no score was produced');
    return `${lines.join('\n')}\n`;
  }
  lines.push(`eval run against client "${report.client}" at ${report.ran_at}`);
  for (const result of report.results) {
    const latency = result.latency_ms === null ? 'n/a' : `${result.latency_ms}ms`;
    const verdict = result.error !== null ? 'ERROR' : result.pass ? 'PASS' : 'FAIL';
    lines.push(
      `${verdict} ${result.task_id} [${result.type}] alias=${result.alias} model=${result.resolved_model} score=${result.score.toFixed(2)} latency=${latency} — ${result.error ?? result.detail}`,
    );
  }
  lines.push(
    `totals: ${report.passed} passed, ${report.failed} failed, ${report.errored} errored, of ${report.results.length} task(s)`,
  );
  if (report.missing_key_env.length > 0) {
    lines.push(`note: these provider key NAMES were absent: ${report.missing_key_env.join(', ')}`);
  }
  return `${lines.join('\n')}\n`;
}

if (process.argv[1] === import.meta.filename) {
  const report = await runSuiteOrBlock(() => {
    throw new Error(
      'no real provider client is implemented in this package; wire one that speaks to the LiteLLM proxy',
    );
  });
  process.stdout.write(formatEvalReport(report));
  process.exitCode = report.status === 'blocked' ? 3 : report.failed + report.errored > 0 ? 1 : 0;
}
