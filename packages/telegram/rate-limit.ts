/**
 * Bounded, deterministic per-sender rate limiting for inbound Telegram updates.
 * Owner: Team E (E1 + E6). Zero dependencies. No timers, no sleeps, no ambient clock.
 *
 * WHY THIS EXISTS
 * `infra/dns-edge.md` requires an origin-side per-sender limit and says it is not
 * optional, because Cloudflare can be bypassed by anyone who learns the origin IP
 * and the Free plan gives exactly one rate-limiting rule with a 10-second counting
 * period. The edge cannot carry this; the origin has to.
 *
 * WHY HERE AND NOT IN task-service
 * Per-SENDER identity only exists in this layer. The webhook is the public entry
 * point and the only place a Telegram user id is known before dispatch. A limit
 * applied downstream can only key on the operator the task-service was told about,
 * which is a value this layer supplies. A separate per-operator limit inside
 * task-service may follow; it is not a substitute for this one.
 *
 * ALGORITHM
 * A lazily-refilled token bucket per (sender, class). Lazy refill means no timers
 * and no background work: the bucket is brought up to date from the injected clock
 * at the moment it is read. Token counts are integers and `lastRefillMs` advances
 * only in whole refill intervals, so the arithmetic is exact and every test is
 * reproducible without sleeping.
 *
 * MEMORY
 * The sender map is an LRU bounded by `maxTrackedSenders`. An unbounded map keyed
 * by an inbound identifier is a memory-exhaustion vector, which is the same shape
 * the update de-duplication set solved with `createSeenSet`. The bound is enforced
 * here, in the primitive, and not left to the call site: a component whose memory
 * safety depends on who calls it is a landmine for the next caller.
 */

/**
 * Milliseconds since the epoch. Deliberately the same shape as the reliability
 * package's `Clock`, but declared locally: this package imports nothing from
 * `packages/reliability/`, and a cross-package import for a one-line type alias
 * would buy coupling and no safety.
 */
export type Clock = () => number;

export const RATE_CLASSES = ['safety', 'readonly', 'standard'] as const;
export type RateClass = (typeof RATE_CLASSES)[number];

/**
 * Every class that a limiter is allowed to refuse.
 *
 * `safety` is absent on purpose, and that absence is the enforcement mechanism:
 * the refused arm of `RateDecision` cannot even be CONSTRUCTED for `/emergency-stop`.
 * This is the same move that closed B-17 — make the dangerous state
 * unrepresentable rather than write a runtime check somebody can later delete.
 */
export type LimitedRateClass = Exclude<RateClass, 'safety'>;

export interface BucketConfig {
  /** Requests available at once from a full bucket. */
  readonly burst: number;
  /** Milliseconds of elapsed time that restore exactly one request. */
  readonly refillIntervalMs: number;
}

/**
 * Defaults are sized for ONE HUMAN OPERATOR on a phone, not for a service.
 * A person cannot meaningfully issue ten task-creating commands in a minute; a
 * script can issue ten thousand. These numbers are the line between those two.
 */
export const DEFAULT_STANDARD_BUCKET: BucketConfig = Object.freeze({
  burst: 10,
  refillIntervalMs: 6_000, // 10 per minute sustained
});

/**
 * Read-only traffic gets its own, larger budget. See `rate-policy.ts` for the
 * reasoning; the short version is that an operator who has run out of budget must
 * still be able to find out what the system is doing.
 */
export const DEFAULT_READONLY_BUCKET: BucketConfig = Object.freeze({
  burst: 20,
  refillIntervalMs: 3_000, // 20 per minute sustained
});

/**
 * The "slow down" reply has its own, much smaller budget.
 *
 * Without this the limiter is an amplifier: every dropped inbound message would
 * produce an outbound Bot API call, so a flood the limiter refused would still
 * cost one outbound message per inbound message. One notice per minute per sender
 * tells a real operator what happened exactly once and tells a flood nothing.
 */
export const DEFAULT_NOTICE_BUCKET: BucketConfig = Object.freeze({
  burst: 1,
  refillIntervalMs: 60_000,
});

/**
 * Upper bound on retained per-sender state. 1000 is far above any plausible
 * allowlist and far below anything that could exhaust memory: each entry is three
 * small objects, so the whole map is on the order of a hundred kilobytes.
 */
export const DEFAULT_MAX_TRACKED_SENDERS = 1_000;

export type RateDecision =
  | { readonly allowed: true; readonly rateClass: RateClass }
  | {
      readonly allowed: false;
      readonly rateClass: LimitedRateClass;
      /** True when a "slow down" reply is within the notice budget. */
      readonly notify: boolean;
      /** Whole seconds until one request is restored. Always at least 1. */
      readonly retryAfterSeconds: number;
    };

export interface RateLimiter {
  /** Consumes one request of `rateClass` for `senderId` and rules on it. */
  readonly check: (senderId: string | number, rateClass: RateClass) => RateDecision;
  /** Number of senders currently retained. Never exceeds `maxTrackedSenders`. */
  readonly tracked: () => number;
  /** Whether this sender currently occupies a slot. */
  readonly isTracked: (senderId: string | number) => boolean;
  readonly maxTrackedSenders: number;
}

export interface RateLimitConfig {
  readonly clock: Clock;
  readonly standard?: BucketConfig;
  readonly readonly?: BucketConfig;
  readonly notice?: BucketConfig;
  readonly maxTrackedSenders?: number;
}

interface Bucket {
  tokens: number;
  lastRefillMs: number;
}

interface SenderState {
  readonly standard: Bucket;
  readonly reads: Bucket;
  readonly notice: Bucket;
}

function assertBucket(config: BucketConfig, label: string): BucketConfig {
  if (!Number.isInteger(config.burst) || config.burst < 1) {
    throw new RangeError(`${label} burst must be a positive integer`);
  }
  if (!Number.isInteger(config.refillIntervalMs) || config.refillIntervalMs < 1) {
    throw new RangeError(`${label} refillIntervalMs must be a positive integer`);
  }
  return config;
}

function newBucket(config: BucketConfig, nowMs: number): Bucket {
  return { tokens: config.burst, lastRefillMs: nowMs };
}

/**
 * Brings a bucket up to date.
 *
 * A non-positive elapsed time restores nothing. That covers a clock that went
 * backwards (NTP correction, a manual clock rewound in a test): the bucket simply
 * does not refill until real time passes its recorded mark, which fails CLOSED.
 * Granting credit for negative elapsed time would let a clock adjustment reset
 * every operator's budget.
 */
function refill(bucket: Bucket, config: BucketConfig, nowMs: number): void {
  const elapsed = nowMs - bucket.lastRefillMs;
  if (elapsed <= 0) return;
  const restored = Math.floor(elapsed / config.refillIntervalMs);
  if (restored <= 0) return;
  bucket.tokens = Math.min(config.burst, bucket.tokens + restored);
  // Advance by whole intervals only, so the sub-interval remainder is carried
  // forward instead of being silently discarded on every call.
  bucket.lastRefillMs += restored * config.refillIntervalMs;
}

function retryAfterSeconds(bucket: Bucket, config: BucketConfig, nowMs: number): number {
  const waitMs = bucket.lastRefillMs + config.refillIntervalMs - nowMs;
  return Math.max(1, Math.ceil(waitMs / 1_000));
}

export function createRateLimiter(config: RateLimitConfig): RateLimiter {
  const standardConfig = assertBucket(config.standard ?? DEFAULT_STANDARD_BUCKET, 'standard');
  const readonlyConfig = assertBucket(config.readonly ?? DEFAULT_READONLY_BUCKET, 'readonly');
  const noticeConfig = assertBucket(config.notice ?? DEFAULT_NOTICE_BUCKET, 'notice');
  const maxTrackedSenders = config.maxTrackedSenders ?? DEFAULT_MAX_TRACKED_SENDERS;
  if (!Number.isInteger(maxTrackedSenders) || maxTrackedSenders < 1) {
    throw new RangeError('maxTrackedSenders must be a positive integer');
  }

  const { clock } = config;
  const senders = new Map<string, SenderState>();

  /**
   * Fetches or creates the sender's state and marks it most-recently-used.
   * On overflow the least-recently-used sender is dropped. Dropping a sender
   * resets its budget, which is why `dispatcher.ts` only ever reaches this code
   * for an ALREADY-ALLOWLISTED id: if arbitrary inbound ids could take slots, an
   * attacker could flood random ids to evict the real operator and hand them a
   * fresh budget, turning the limiter into a tool for defeating the limit.
   */
  function stateFor(key: string, nowMs: number): SenderState {
    const existing = senders.get(key);
    if (existing !== undefined) {
      senders.delete(key);
      senders.set(key, existing);
      return existing;
    }
    const fresh: SenderState = {
      standard: newBucket(standardConfig, nowMs),
      reads: newBucket(readonlyConfig, nowMs),
      notice: newBucket(noticeConfig, nowMs),
    };
    senders.set(key, fresh);
    while (senders.size > maxTrackedSenders) {
      const oldest = senders.keys().next();
      if (oldest.done === true) break;
      senders.delete(oldest.value);
    }
    return fresh;
  }

  return Object.freeze({
    maxTrackedSenders,
    tracked: () => senders.size,
    isTracked: (senderId: string | number) => senders.has(String(senderId)),
    check: (senderId: string | number, rateClass: RateClass): RateDecision => {
      // `/emergency-stop` is never refused and never even allocates a slot, so
      // safety traffic can neither be throttled nor evict an operator's buckets.
      if (rateClass === 'safety') return { allowed: true, rateClass };

      const nowMs = clock();
      const state = stateFor(String(senderId), nowMs);
      const isRead = rateClass === 'readonly';
      const bucket = isRead ? state.reads : state.standard;
      const bucketConfig = isRead ? readonlyConfig : standardConfig;

      refill(bucket, bucketConfig, nowMs);
      if (bucket.tokens >= 1) {
        bucket.tokens -= 1;
        return { allowed: true, rateClass };
      }

      refill(state.notice, noticeConfig, nowMs);
      const notify = state.notice.tokens >= 1;
      if (notify) state.notice.tokens -= 1;

      return {
        allowed: false,
        rateClass,
        notify,
        retryAfterSeconds: retryAfterSeconds(bucket, bucketConfig, nowMs),
      };
    },
  });
}
