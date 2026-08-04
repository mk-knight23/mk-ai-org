/**
 * Outbound text safety for the Telegram channel.
 * Owner: Team E. Zero dependencies. Pure functions only.
 *
 * Pipeline order is deliberate and MUST NOT be reordered:
 *   stripControlCharacters -> redactSecrets -> escape -> chunk
 * Redaction runs before escaping so escape characters cannot be used to hide a
 * secret from the redactor.
 */

/** Telegram hard limit for sendMessage text. */
export const TELEGRAM_MAX_MESSAGE_CHARS = 4096;

/** Characters Telegram requires to be backslash-escaped in MarkdownV2. */
export const MARKDOWN_V2_SPECIALS: readonly string[] = Object.freeze([
  '_', '*', '[', ']', '(', ')', '~', '`', '>', '#', '+', '-', '=', '|', '{', '}', '.', '!', '\\',
]);

const MARKDOWN_V2_SET = new Set(MARKDOWN_V2_SPECIALS);

export const REDACTION_PLACEHOLDER = '[REDACTED]';

/** Shell metacharacters. Presence is flagged; nothing here is ever executed. */
const SHELL_METACHARACTERS: readonly string[] = Object.freeze([
  ';', '|', '&', '$', '`', '>', '<', '(', ')', '{', '}', '\n', '\r', '\\',
]);

/**
 * Redaction rules. Ordered: most specific first.
 * Every rule replaces only the secret material, never the surrounding label,
 * so the operator still sees WHAT was redacted.
 */
const REDACTION_RULES: readonly { readonly pattern: RegExp; readonly replacement: string }[] =
  Object.freeze([
    {
      pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
      replacement: '[REDACTED_PRIVATE_KEY]',
    },
    // URL userinfo: scheme://user:password@host. Keeps the scheme and the user so
    // an operator can still identify the connection; drops the password.
    {
      pattern: /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s:@/]+):([^\s@/]+)@/g,
      replacement: `$1$2:${REDACTION_PLACEHOLDER}@`,
    },
    /**
     * UPPER_SNAKE configuration variable whose NAME implies a secret or a
     * connection string, in any separator form (`NAME=v`, `NAME: v`, `NAME = v`,
     * `NAME : v`). The name stays visible so the operator learns WHICH variable
     * was mentioned; only the value is destroyed.
     * Covers names that carry none of the lowercase labelled words below, which
     * is how DATABASE_URL and GPG_RECIPIENT previously leaked.
     */
    {
      // The lookahead asserts the UPPER_SNAKE run CONTAINS a sensitive word, so
      // the underscore in N8N_ENCRYPTION_KEY does not block the match.
      pattern:
        /\b(?=[A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PWD|CREDENTIAL|RECIPIENT|URL|URI|DSN|AUTH|PAT|SALT))([A-Z][A-Z0-9_]*)(\s*[:=]\s*)("?)([^\s"']+)\3/g,
      replacement: `$1$2${REDACTION_PLACEHOLDER}`,
    },
    // Telegram bot token shape: <numeric bot id>:<35+ char secret>
    { pattern: /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g, replacement: '[REDACTED_BOT_TOKEN]' },
    // JSON web tokens
    {
      pattern: /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g,
      replacement: '[REDACTED_JWT]',
    },
    { pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{8,}={0,2}/gi, replacement: 'Bearer [REDACTED]' },
    // Prefixed provider/host key shapes
    {
      pattern: /\b(sk|pk|rk|ghp|gho|ghu|ghs|ghr|xoxb|xoxp|xoxa|xoxr|xoxs)[-_][A-Za-z0-9_-]{12,}\b/g,
      replacement: '[REDACTED_KEY]',
    },
    // label: value / label = value where the label looks sensitive
    {
      pattern:
        /\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|auth)[A-Za-z0-9_.-]*)(\s*[:=]\s*)"?([^\s"',;)]+)"?/gi,
      replacement: `$1$2${REDACTION_PLACEHOLDER}`,
    },
    // ANY_UPPER_SNAKE_ENV=value
    { pattern: /\b([A-Z][A-Z0-9_]{4,})=([^\s]+)/g, replacement: `$1=${REDACTION_PLACEHOLDER}` },
  ]);

/**
 * Removes C0/C1 control characters (keeping \n and \t) plus zero-width and
 * bidirectional-override characters that can be used to spoof an approval card.
 */
export function stripControlCharacters(input: string): string {
  let out = '';
  for (const ch of input) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\n' || ch === '\t') {
      out += ch;
      continue;
    }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
    if (code >= 0x200b && code <= 0x200f) continue;
    if (code >= 0x202a && code <= 0x202e) continue;
    if (code >= 0x2066 && code <= 0x2069) continue;
    if (code === 0xfeff) continue;
    out += ch;
  }
  return out;
}

export function escapeMarkdownV2(input: string): string {
  let out = '';
  for (const ch of input) {
    if (MARKDOWN_V2_SET.has(ch)) out += '\\';
    out += ch;
  }
  return out;
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Strips anything resembling a credential. Never throws. */
export function redactSecrets(input: string): string {
  let out = input;
  for (const rule of REDACTION_RULES) {
    out = out.replace(rule.pattern, rule.replacement);
  }
  return out;
}

export function hasShellMetacharacters(input: string): boolean {
  for (const ch of SHELL_METACHARACTERS) {
    if (input.includes(ch)) return true;
  }
  return false;
}

/** Bound on decoding passes so a crafted nested encoding cannot spin. */
export const MAX_DECODE_PASSES = 5;

/**
 * Percent-decodes repeatedly until the string stops changing, so single, mixed
 * and double encodings (`%2f`, `%5c`, `%252e`) all collapse to their literal form
 * before any traversal check runs. Invalid sequences degrade gracefully.
 */
export function decodeRepeatedly(input: string): string {
  let current = input;
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      // Not a valid encoding; still unwrap the double-encoded percent sign.
      next = current.replace(/%25/gi, '%');
    }
    if (next === current) return current;
    current = next;
  }
  return current;
}

export function containsPathTraversal(input: string): boolean {
  // `..;/` is a path-parameter trick; stripping `;` normalizes it to `../`.
  const normalized = decodeRepeatedly(input)
    .replace(/\\/g, '/')
    .replace(/;/g, '')
    .toLowerCase();
  if (normalized.includes('../') || normalized.includes('/..')) return true;
  if (normalized === '..' || normalized.endsWith('/..')) return true;
  if (normalized.startsWith('/')) return true;
  if (/%2e%2e/.test(normalized)) return true;
  return /^[a-z]:\//.test(normalized);
}

/**
 * Maps typographic apostrophes to ASCII. iOS and macOS substitute U+2019
 * automatically, so a real Telegram message says "don’t", not "don't". Pattern
 * matching must see one canonical form.
 *
 * Deliberately excludes the backtick: it is a shell metacharacter, not an
 * apostrophe, and folding it here would hide it from hasShellMetacharacters().
 */
export function normalizeApostrophes(input: string): string {
  return input.replace(/[‘’ʼ′]/g, "'");
}

/** Trailing backslashes would orphan a MarkdownV2 escape across a chunk edge. */
function trailingBackslashCount(chars: readonly string[], endExclusive: number): number {
  let count = 0;
  let i = endExclusive - 1;
  while (i >= 0 && chars[i] === '\\') {
    count += 1;
    i -= 1;
  }
  return count;
}

/**
 * Splits text into Telegram-sized chunks without splitting a code point or
 * orphaning a MarkdownV2 escape. Prefers newline, then space, then hard cut.
 */
export function chunkMessage(
  input: string,
  limit: number = TELEGRAM_MAX_MESSAGE_CHARS,
): readonly string[] {
  if (limit < 2) throw new RangeError('chunk limit must be at least 2');
  const chars = Array.from(input);
  if (chars.length === 0) return Object.freeze([]);
  if (chars.length <= limit) return Object.freeze([input]);

  const chunks: string[] = [];
  let start = 0;
  while (start < chars.length) {
    let end = Math.min(start + limit, chars.length);
    if (end < chars.length) {
      const window = chars.slice(start, end);
      const nl = window.lastIndexOf('\n');
      const sp = window.lastIndexOf(' ');
      const cut = nl > 0 ? nl + 1 : sp > 0 ? sp + 1 : window.length;
      end = start + cut;
    }
    // Never end a chunk on an unpaired escape backslash.
    while (end > start + 1 && trailingBackslashCount(chars, end) % 2 === 1) {
      end -= 1;
    }
    chunks.push(chars.slice(start, end).join(''));
    start = end;
  }
  return Object.freeze(chunks);
}

export interface OutboundOptions {
  readonly parseMode?: 'MarkdownV2' | 'HTML' | 'None';
  readonly limit?: number;
  readonly redact?: boolean;
}

/**
 * Full outbound pipeline. Returns Telegram-ready chunks.
 * Default behaviour is the safe one: redaction ON, MarkdownV2 escaping ON.
 */
export function prepareOutbound(
  input: string,
  options: OutboundOptions = {},
): readonly string[] {
  const parseMode = options.parseMode ?? 'MarkdownV2';
  const limit = options.limit ?? TELEGRAM_MAX_MESSAGE_CHARS;
  const shouldRedact = options.redact ?? true;

  const cleaned = stripControlCharacters(input);
  const redacted = shouldRedact ? redactSecrets(cleaned) : cleaned;
  const escaped =
    parseMode === 'MarkdownV2'
      ? escapeMarkdownV2(redacted)
      : parseMode === 'HTML'
        ? escapeHtml(redacted)
        : redacted;
  return chunkMessage(escaped, limit);
}
