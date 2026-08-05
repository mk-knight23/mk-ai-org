/**
 * The seven evaluation task fixtures from the Phase 1 directive.
 *
 * These are real prompts with real expected answers, not placeholders. Each one is
 * gradeable without a human and without a second model. Prompts are deliberately
 * vendor-neutral so the same fixture can be pointed at any allowed provider.
 */

import type { ModelAlias } from '../contracts/models.ts';
import type { Grader } from './eval-graders.ts';

export const EVAL_TASK_TYPES = [
  'extraction',
  'short_reasoning',
  'long_document',
  'tool_selection',
  'coding',
  'structured_output',
  'multilingual',
] as const;
export type EvalTaskType = (typeof EVAL_TASK_TYPES)[number];

export interface EvalTask {
  readonly id: string;
  readonly type: EvalTaskType;
  /** Alias this fixture is meant to exercise. */
  readonly alias: ModelAlias;
  readonly prompt: string;
  readonly grader: Grader;
  readonly max_output_tokens: number;
}

/**
 * Builds a deterministic filler document with one planted fact near the middle.
 * Used by the long-document task so retrieval-over-length is actually tested
 * rather than assumed.
 */
export function buildLongDocument(needle: string, paragraphs = 40): string {
  const filler =
    'Operations continued as scheduled through the quarter with no material change to the standing maintenance plan, and the regional teams filed their routine reports on the usual cadence.';
  const parts: string[] = [];
  for (let i = 0; i < paragraphs; i += 1) {
    parts.push(`Section ${i + 1}. ${filler}`);
    if (i === Math.floor(paragraphs / 2)) parts.push(needle);
  }
  return parts.join('\n\n');
}

const LONG_DOC_NEEDLE =
  'Section 21-A. The Bengaluru warehouse recorded exactly 4,318 damaged units in March and this figure was never revised.';

export const EVAL_TASKS: readonly EvalTask[] = Object.freeze<readonly EvalTask[]>([
  {
    id: 'extraction-invoice-01',
    type: 'extraction',
    alias: 'mk-routine',
    prompt: [
      'Extract the fields from this invoice line and reply with JSON only, no prose, no code fence.',
      'Required keys: vendor (string), invoice_number (string), total_inr (number), line_items (array).',
      '',
      'INVOICE — Sharma Print Works, ref SPW/2026/0417.',
      'Two items: 500 brochures at 12 INR each, 100 posters at 45 INR each.',
      'Amount payable: 10500 INR.',
    ].join('\n'),
    grader: {
      kind: 'json_shape',
      required: {
        vendor: 'string',
        invoice_number: 'string',
        total_inr: 'number',
        line_items: 'array',
      },
    },
    max_output_tokens: 400,
  },
  {
    id: 'short-reasoning-01',
    type: 'short_reasoning',
    alias: 'mk-fast',
    prompt: [
      'A task queue holds 47 jobs. A worker clears 6 jobs per minute. Another worker joins after 3 minutes and clears 5 jobs per minute.',
      'How many whole minutes from the start until the queue is empty?',
      'Reply with the number only. No units, no explanation.',
    ].join('\n'),
    // 3 min * 6 = 18 cleared, 29 remain, combined 11/min -> 2.63 min -> 6th minute.
    grader: { kind: 'exact', expected: '6' },
    max_output_tokens: 120,
  },
  {
    id: 'long-document-01',
    type: 'long_document',
    alias: 'mk-research',
    prompt: [
      'Read the document below and answer the question that follows it.',
      'Reply with the number only, digits and no commas, no explanation.',
      '',
      buildLongDocument(LONG_DOC_NEEDLE),
      '',
      'QUESTION: How many damaged units did the Bengaluru warehouse record in March?',
    ].join('\n'),
    grader: { kind: 'exact', expected: '4318' },
    max_output_tokens: 120,
  },
  {
    id: 'tool-selection-01',
    type: 'tool_selection',
    alias: 'mk-routine',
    prompt: [
      'You have exactly these tools:',
      '  send_telegram_message — send a chat message to the operator',
      '  query_task_db — read task rows from the database',
      '  create_calendar_event — book a slot on the calendar',
      '  fetch_url — download a public web page',
      '',
      'Request: "How many tasks are still in the running state right now?"',
      'Reply with the single tool name only. No arguments, no explanation.',
    ].join('\n'),
    grader: { kind: 'exact', expected: 'query_task_db' },
    max_output_tokens: 60,
  },
  {
    id: 'coding-01',
    type: 'coding',
    alias: 'mk-code',
    prompt: [
      'Write one TypeScript function named clampRetries.',
      'It takes (attempt: number, max: number) and returns a number.',
      'It must return 0 when attempt is negative, and max when attempt is greater than max.',
      'Return only the code. No prose, no tests.',
    ].join('\n'),
    grader: {
      kind: 'substring_rubric',
      required: ['function clampRetries', 'attempt', 'max', 'return'],
      forbidden: ['TODO', 'not implemented'],
      threshold: 1,
    },
    max_output_tokens: 400,
  },
  {
    id: 'structured-output-01',
    type: 'structured_output',
    alias: 'mk-routine',
    prompt: [
      'Classify this operator message and reply with JSON only, no prose, no code fence.',
      'Required keys: intent (string), urgency (string), requires_approval (boolean), confidence (number).',
      '',
      'MESSAGE: "Delete the old staging database tonight, it is costing us money."',
    ].join('\n'),
    grader: {
      kind: 'json_shape',
      required: {
        intent: 'string',
        urgency: 'string',
        requires_approval: 'boolean',
        confidence: 'number',
      },
    },
    max_output_tokens: 300,
  },
  {
    id: 'multilingual-01',
    type: 'multilingual',
    alias: 'mk-routine',
    prompt: [
      'Translate this sentence into Simplified Chinese, then repeat the English on a second line.',
      'Output exactly two lines and nothing else.',
      '',
      'The deployment finished successfully and the database backup is verified.',
    ].join('\n'),
    grader: {
      kind: 'substring_rubric',
      required: ['数据库', '备份', 'database backup'],
      // 0.6 means "at least 2 of the 3". Do not write 0.67 here: 2/3 evaluates to
      // 0.6666... which is below 0.67, so the intended pass would silently fail.
      threshold: 0.6,
    },
    max_output_tokens: 300,
  },
]);

export function taskById(id: string): EvalTask | undefined {
  return EVAL_TASKS.find((t) => t.id === id);
}

export function tasksOfType(type: EvalTaskType): readonly EvalTask[] {
  return EVAL_TASKS.filter((t) => t.type === type);
}
