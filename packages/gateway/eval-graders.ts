/**
 * Deterministic graders for the evaluation harness.
 *
 * Every grader here is a pure function of (grader spec, model output). No model
 * judges another model, nothing is scored by vibes, and the same output always
 * produces the same score. That is what makes a regression in the report real.
 */

export type JsonFieldType = 'string' | 'number' | 'boolean' | 'array' | 'object';

export interface ExactGrader {
  readonly kind: 'exact';
  readonly expected: string;
}

export interface JsonShapeGrader {
  readonly kind: 'json_shape';
  /** Field name -> required type. Extra fields in the output are tolerated. */
  readonly required: Readonly<Record<string, JsonFieldType>>;
}

export interface SubstringRubricGrader {
  readonly kind: 'substring_rubric';
  /** Case-insensitive substrings that should all appear. */
  readonly required: readonly string[];
  /** Any of these appearing fails the task outright. */
  readonly forbidden?: readonly string[];
  /** Fraction of `required` that must be present to pass, 0..1. */
  readonly threshold: number;
}

export type Grader = ExactGrader | JsonShapeGrader | SubstringRubricGrader;

export interface GradeOutcome {
  readonly pass: boolean;
  /** 0..1. */
  readonly score: number;
  readonly detail: string;
}

function normalise(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.!]+$/, '');
}

function gradeExact(grader: ExactGrader, output: string): GradeOutcome {
  const got = normalise(output);
  const want = normalise(grader.expected);
  const pass = got === want;
  return {
    pass,
    score: pass ? 1 : 0,
    detail: pass ? 'exact match' : `expected "${want}", got "${got.slice(0, 120)}"`,
  };
}

/**
 * Pulls the first JSON object out of a model response, tolerating a ```json fence
 * or surrounding prose. Returns null when nothing parses — a model that cannot
 * emit valid JSON has failed the structured-output task, not confused the grader.
 */
export function extractJsonObject(output: string): Record<string, unknown> | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(output);
  const candidates = [fenced?.[1], output].filter((c): c is string => typeof c === 'string');
  for (const candidate of candidates) {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start === -1 || end <= start) continue;
    try {
      const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try the next candidate; a parse failure here is a legitimate task failure.
    }
  }
  return null;
}

function typeOf(value: unknown): JsonFieldType | 'null' | 'undefined' {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'array';
  const primitive = typeof value;
  if (primitive === 'string' || primitive === 'number' || primitive === 'boolean') return primitive;
  return 'object';
}

function gradeJsonShape(grader: JsonShapeGrader, output: string): GradeOutcome {
  const parsed = extractJsonObject(output);
  const fields = Object.entries(grader.required);
  if (parsed === null) {
    return { pass: false, score: 0, detail: 'no parseable JSON object in the output' };
  }
  const problems: string[] = [];
  let matched = 0;
  for (const [field, wantType] of fields) {
    const actualType = typeOf(parsed[field]);
    if (actualType === wantType) {
      matched += 1;
      continue;
    }
    problems.push(`${field}: expected ${wantType}, got ${actualType}`);
  }
  const score = fields.length === 0 ? 1 : matched / fields.length;
  return {
    pass: problems.length === 0,
    score,
    detail: problems.length === 0 ? `all ${fields.length} field(s) correct` : problems.join('; '),
  };
}

function gradeSubstringRubric(grader: SubstringRubricGrader, output: string): GradeOutcome {
  const haystack = output.toLowerCase();
  const banned = (grader.forbidden ?? []).filter((f) => haystack.includes(f.toLowerCase()));
  const missing = grader.required.filter((r) => !haystack.includes(r.toLowerCase()));
  const matched = grader.required.length - missing.length;
  const score = grader.required.length === 0 ? 1 : matched / grader.required.length;
  if (banned.length > 0) {
    return { pass: false, score: 0, detail: `forbidden content present: ${banned.join(', ')}` };
  }
  const pass = score >= grader.threshold;
  return {
    pass,
    score,
    detail:
      missing.length === 0
        ? `all ${grader.required.length} rubric item(s) present`
        : `missing: ${missing.join(', ')} (score ${score.toFixed(2)} vs threshold ${grader.threshold})`,
  };
}

export function grade(grader: Grader, output: string): GradeOutcome {
  if (grader.kind === 'exact') return gradeExact(grader, output);
  if (grader.kind === 'json_shape') return gradeJsonShape(grader, output);
  if (grader.kind === 'substring_rubric') return gradeSubstringRubric(grader, output);
  const exhaustive: never = grader;
  throw new TypeError(`eval-graders: unknown grader ${JSON.stringify(exhaustive)}`);
}
