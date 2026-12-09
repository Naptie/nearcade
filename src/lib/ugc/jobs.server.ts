import redis, { ensureConnected } from '$lib/db/redis.server';
import {
  addUgcNeuronUsage,
  callUgcAi,
  isUgcAiConfigured,
  isUgcNeuronBudgetExhausted
} from './api.server';
import {
  invalidateUgcTranslations,
  lookupUgcTranslations,
  persistUgcTranslation
} from './translate.server';
import { UGC_TRANSLATION_ENABLED } from '$lib/constants';
import { ugcTypeKind, type UgcContentType, type UgcLocale } from './types';
import { translationCacheKey } from './hash';
import {
  AUDIT_JOB_LIST_KEY,
  dispatchUgcAuditJobs,
  runUgcAuditJobs,
  type UgcAuditJob
} from './audit.server';
import { AUDITS_COLLECTION, ENTRIES_COLLECTION } from './entries.server';
import mongo from '$lib/db/index.server';

/**
 * Translation job queue — the on-demand half of the read path, and the only
 * translation pipeline. Nothing is translated at write time: when a reader
 * misses the cache, the miss is enqueued here, the background loop calls the
 * Worker, and the result lands in the Mongo/Redis cache. Cheapest-first: only
 * the locales ≥1 reader asked for are ever translated, so we never spend
 * Neurons translating for nobody.
 *
 *   reader miss → enqueueUgcTranslations() → Redis list → job loop →
 *   Worker /v1/translate → persistUgcTranslation() → clients polling
 *   /api/ugc/translations swap in the text.
 *
 * Jobs are content-addressed (dedupe by hash) and fire-and-forget.
 */

/** Durable translation job queue key (shared with the admin jobs monitor). */
export const TRANSLATION_JOB_LIST_KEY = 'nearcade:ugc:jobs';

// ── Cross-process lease lock (protects blue-green deploy overlap) ────────────

const QUEUE_LOCK_KEY = (queue: UgcQueueName) => `nearcade:ugc:lock:${queue}`;
/** Lease TTL: long enough to outlive a slow batch heartbeat, short enough for fast handoff after SIGKILL. */
const QUEUE_LOCK_TTL_MS = 45_000;
/** Heartbeat interval for extending an active lease while a drain pass is running. */
const QUEUE_LOCK_RENEW_MS = 15_000;

const RENEW_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
else
  return 0
end
`;

const RELEASE_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
else
  return 0
end
`;

/**
 * Acquire a per-queue Redis lease so at most one Node process drains a queue
 * at a time (e.g. during blue-green deployments when old and new instances
 * overlap). Returns `null` when another instance holds the lease or Redis is
 * unavailable; otherwise runs `fn` with periodic lease renewal and releases
 * the lock atomically on completion.
 */
const withUgcQueueLock = async <T>(
  queue: UgcQueueName,
  fn: (isLeaseValid: () => boolean) => Promise<T>
): Promise<T | null> => {
  await ensureConnected();
  const key = QUEUE_LOCK_KEY(queue);
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
  const acquired = await redis.set(key, token, { NX: true, PX: QUEUE_LOCK_TTL_MS });
  if (acquired !== 'OK') return null;

  let leaseValid = true;
  const renewTimer = setInterval(() => {
    if (!leaseValid) return;
    void redis
      .eval(RENEW_LOCK_SCRIPT, {
        keys: [key],
        arguments: [token, String(QUEUE_LOCK_TTL_MS)]
      })
      .then((extended) => {
        if (Number(extended) !== 1) leaseValid = false;
      })
      .catch((err) => {
        console.warn(`[UGCJobs] Failed to renew ${queue} lock:`, err);
      });
  }, QUEUE_LOCK_RENEW_MS);
  if (typeof renewTimer.unref === 'function') renewTimer.unref();

  try {
    return await fn(() => leaseValid);
  } finally {
    clearInterval(renewTimer);
    leaseValid = false;
    try {
      await redis.eval(RELEASE_LOCK_SCRIPT, {
        keys: [key],
        arguments: [token]
      });
    } catch (err) {
      console.warn(`[UGCJobs] Failed to release ${queue} lock:`, err);
    }
  }
};

// ── Throughput tracking (drives the admin queue ETA) ────────────────────────

export type UgcQueueName = 'audit' | 'translation';
const THROUGHPUT_KEY = (queue: UgcQueueName) => `nearcade:ugc:throughput:${queue}`;
/** Sliding window over which the average processing rate is measured. */
const THROUGHPUT_WINDOW_MS = 5 * 60_000;
/** Lower bound on the observed span so a single early batch can't blow up the rate. */
const THROUGHPUT_MIN_SPAN_MS = 30_000;

/** Record that `count` jobs just left `queue` after being fully processed. */
const recordUgcThroughput = async (queue: UgcQueueName, count: number): Promise<void> => {
  if (count <= 0) return;
  try {
    const key = THROUGHPUT_KEY(queue);
    const now = Date.now();
    await redis
      .multi()
      .zAdd(key, { score: now, value: `${now}:${count}:${Math.random().toString(36).slice(2, 8)}` })
      .zRemRangeByScore(key, 0, now - THROUGHPUT_WINDOW_MS)
      .pExpire(key, THROUGHPUT_WINDOW_MS * 2)
      .exec();
  } catch (err) {
    console.error('[UGCJobs] Failed to record throughput:', err);
  }
};

/**
 * Estimated seconds to drain `queued` jobs at the average rate measured over
 * the recent window. `0` for an empty queue; `null` when there is a backlog
 * but no completions to extrapolate from.
 */
export const getUgcQueueEtaSeconds = async (
  queue: UgcQueueName,
  queued: number
): Promise<number | null> => {
  if (queued <= 0) return 0;
  try {
    await ensureConnected();
    const now = Date.now();
    const windowStart = now - THROUGHPUT_WINDOW_MS;
    const events = await redis.zRangeWithScores(THROUGHPUT_KEY(queue), windowStart, '+inf', {
      BY: 'SCORE'
    });
    if (events.length === 0) return null;
    const counts = events.map((event) => Number(event.value.split(':')[1]) || 0);
    const first = events[0].score;
    const last = events[events.length - 1].score;
    let drainSeconds: number;
    if (events.length >= 2 && last > first) {
      // Rate is measured strictly between completions (the first event only
      // marks the start), so idle time since the last batch can't dilute it.
      let completed = 0;
      for (let i = 1; i < counts.length; i++) completed += counts[i];
      if (completed <= 0) return null;
      drainSeconds = queued / (completed / ((last - first) / 1000));
    } else {
      // Single batch so far: fall back to the batch size over the observed span.
      const span = Math.max(now - first, THROUGHPUT_MIN_SPAN_MS);
      if (counts[0] <= 0) return null;
      drainSeconds = queued / (counts[0] / (span / 1000));
    }
    // The queue only shrinks when a batch lands, so the raw estimate is flat
    // between batches. Count down from the last completion for a steady tick.
    const sinceLast = (now - last) / 1000;
    return Math.max(1, Math.ceil(drainSeconds - sinceLast));
  } catch (err) {
    console.error('[UGCJobs] Failed to compute ETA:', err);
    return null;
  }
};

interface TranslationJob {
  /** Content hash of the source text. */
  hash: string;
  /** Normalized source text (needed to re-issue translation later). */
  text: string;
  /** Locales requested by readers. */
  targets: UgcLocale[];
  /** Optional content type for Worker prompt context (e.g. `shop_address`, `game_cost`). */
  type?: UgcContentType;
  /** Failed-tick counter, bumped on each rotation (retry cap below). */
  attempts?: number;
}

/**
 * Failed ticks after which a still-queued job is no longer reported to
 * readers as pending: it keeps retrying in the background, but a backend
 * that rejects the text (e.g. over-length while the self-host is offline)
 * must not hold reader toasts open for the whole retry budget.
 */
const READER_WAIT_MAX_ATTEMPTS = 3;

/** Every `hash:locale` key covered by a raw queue entry (malformed → none). */
const queuedJobKeys = (raw: string, readerVisibleOnly = false): string[] => {
  try {
    const job = JSON.parse(raw) as TranslationJob;
    if (!job?.hash || !Array.isArray(job.targets)) return [];
    if (readerVisibleOnly && (job.attempts ?? 0) >= READER_WAIT_MAX_ATTEMPTS) return [];
    return job.targets.map((target) => translationCacheKey(job.hash, target));
  } catch {
    return [];
  }
};

/**
 * Cooldown marker for a `hash:locale` whose job exhausted its retries.
 * While set, reader misses neither re-enqueue the key nor wait on it, so a
 * permanently failing text can't loop through the whole retry budget on
 * every page view.
 */
const FAILED_KEY_PREFIX = 'nearcade:ugc:failed:';
const FAILED_COOLDOWN_SECONDS = 60 * 60;

/**
 * `hash:locale` keys readers should keep waiting on: queued (or running at
 * the head) and not yet stalled past READER_WAIT_MAX_ATTEMPTS. A job leaves
 * the list only after its translations are persisted, so "absent from both
 * the cache and this set" means no translation is coming soon for that key.
 * Empty when nothing drains the queue or Redis is unreachable — readers then
 * stop waiting. Never throws.
 */
export const queuedUgcTranslationKeys = async (): Promise<Set<string>> => {
  if (!UGC_TRANSLATION_ENABLED || !isUgcAiConfigured()) return new Set();
  try {
    await ensureConnected();
    const entries = await redis.lRange(TRANSLATION_JOB_LIST_KEY, 0, -1);
    return new Set(entries.flatMap((entry) => queuedJobKeys(entry, true)));
  } catch (err) {
    console.error('[UGCTranslate] Queue inspection failed:', err);
    return new Set();
  }
};

/**
 * Snapshot of all hashes currently sitting in the translation queue, mapped to
 * their queued target locales. Used by the admin UGC list filter and status
 * badges. Never throws.
 */
export const getQueuedUgcTranslationMap = async (): Promise<Map<string, UgcLocale[]>> => {
  const out = new Map<string, UgcLocale[]>();
  try {
    await ensureConnected();
    const entries = await redis.lRange(TRANSLATION_JOB_LIST_KEY, 0, -1);
    for (const raw of entries) {
      try {
        const job = JSON.parse(raw) as TranslationJob;
        if (!job?.hash || !Array.isArray(job.targets) || job.targets.length === 0) continue;
        const existing = out.get(job.hash) ?? [];
        for (const target of job.targets) {
          if (!existing.includes(target)) existing.push(target);
        }
        out.set(job.hash, existing);
      } catch {
        // Ignore malformed queue entries.
      }
    }
  } catch (err) {
    console.error('[UGCTranslate] Queue map inspection failed:', err);
  }
  return out;
};

/**
 * Enqueue translation work for (hash, source text) pairs the reader's locale
 * has no cached translation for. Dedupes against the cache and existing
 * queued/in-flight entries. The queue length is capped: the enqueue path is
 * reachable from an unauthenticated endpoint, and a flood must never turn
 * into unbounded backend work.
 *
 * Returns the `hash:locale` keys that are queued once this call returns
 * (freshly pushed or already waiting) — callers use it to tell readers which
 * misses are worth waiting for. Never throws.
 */
const TRANSLATION_QUEUE_MAX_LENGTH = 200;

export const enqueueUgcTranslations = async (
  requests: { hash: string; text: string; target: UgcLocale; type?: UgcContentType }[]
): Promise<Set<string>> => {
  const queuedKeys = new Set<string>();
  // Site-wide switch — see UGC_TRANSLATION_ENABLED in constants.ts.
  if (!UGC_TRANSLATION_ENABLED) return queuedKeys;
  if (!isUgcAiConfigured() || requests.length === 0) return queuedKeys;

  try {
    await ensureConnected();

    const entries = await redis.lRange(TRANSLATION_JOB_LIST_KEY, 0, -1);
    // Dedupe against everything queued, but only report jobs still worth
    // waiting for.
    const inQueue = new Set(entries.flatMap((entry) => queuedJobKeys(entry)));
    for (const entry of entries) {
      for (const key of queuedJobKeys(entry, true)) queuedKeys.add(key);
    }

    // Dedupe against the durable cache — one batched read per target locale
    // (callers may pass the same hash for several locales).
    const byTarget = new Map<UgcLocale, Set<string>>();
    const textByHash = new Map<string, string>();
    const typeByHash = new Map<string, UgcContentType>();
    for (const { hash, text, target, type } of requests) {
      textByHash.set(hash, text);
      if (type && !typeByHash.has(hash)) typeByHash.set(hash, type);
      const hashes = byTarget.get(target) ?? new Set<string>();
      hashes.add(hash);
      byTarget.set(target, hashes);
    }
    const fresh = new Map<string, TranslationJob>();
    for (const [target, hashes] of byTarget) {
      const cached = await lookupUgcTranslations([...hashes], target);
      const candidates = [...hashes].filter(
        (hash) => !cached.has(hash) && !inQueue.has(translationCacheKey(hash, target))
      );
      if (candidates.length === 0) continue;
      const cooling = await redis.mGet(
        candidates.map((hash) => FAILED_KEY_PREFIX + translationCacheKey(hash, target))
      );
      for (const [index, hash] of candidates.entries()) {
        if (cooling[index] !== null) continue;
        const job = fresh.get(hash);
        if (job) job.targets.push(target);
        else {
          const type = typeByHash.get(hash);
          fresh.set(hash, {
            hash,
            text: textByHash.get(hash) ?? '',
            targets: [target],
            ...(type ? { type } : {})
          });
        }
      }
    }
    if (fresh.size === 0) return queuedKeys;

    if (entries.length >= TRANSLATION_QUEUE_MAX_LENGTH) {
      console.warn(
        `[UGCTranslate] Queue at capacity (${entries.length} >= ${TRANSLATION_QUEUE_MAX_LENGTH}); dropping ${fresh.size} job(s)`
      );
      return queuedKeys;
    }

    const jobs = [...fresh.values()].slice(0, TRANSLATION_QUEUE_MAX_LENGTH - entries.length);
    await redis.rPush(
      TRANSLATION_JOB_LIST_KEY,
      jobs.map((job) => JSON.stringify(job))
    );
    for (const job of jobs) {
      for (const target of job.targets) queuedKeys.add(translationCacheKey(job.hash, target));
    }
    console.log(`[UGCTranslate] Enqueued ${jobs.length} translation job(s)`);
    wakeTranslationDrain();
  } catch (err) {
    console.error('[UGCTranslate] Enqueue failed:', err);
  }
  return queuedKeys;
};

const ADMIN_TRANSLATION_QUEUE_MAX_LENGTH = 5000;

/**
 * Admin-initiated proactive translation dispatch. Mirrors `dispatchUgcAuditJobs`:
 * clears failure cooldowns for the requested `(hash, target)` pairs, optionally
 * invalidates existing cache entries (`force`), dedupes against queued jobs,
 * pushes work onto `TRANSLATION_JOB_LIST_KEY`, and wakes the drain loop.
 *
 * Returns the number of unique hashes freshly enqueued.
 */
export const dispatchUgcTranslationJobs = async (
  items: { hash: string; text: string; type?: UgcContentType }[],
  targets: UgcLocale[],
  options: { force?: boolean } = {}
): Promise<number> => {
  const uniqueTargets = [...new Set(targets)];
  if (!UGC_TRANSLATION_ENABLED || !isUgcAiConfigured()) return 0;
  if (items.length === 0 || uniqueTargets.length === 0) return 0;

  const textByHash = new Map<string, string>();
  const typeByHash = new Map<string, UgcContentType>();
  for (const { hash, text, type } of items) {
    if (hash && text.trim() && !textByHash.has(hash)) {
      textByHash.set(hash, text);
    }
    if (hash && type && !typeByHash.has(hash)) {
      typeByHash.set(hash, type);
    }
  }
  if (textByHash.size === 0) return 0;

  await ensureConnected();

  const hashes = [...textByHash.keys()];

  // Clear failure cooldown markers so previously failed items can be retried.
  const cooldownKeys = hashes.flatMap((hash) =>
    uniqueTargets.map((target) => FAILED_KEY_PREFIX + translationCacheKey(hash, target))
  );
  for (let i = 0; i < cooldownKeys.length; i += 500) {
    await redis.del(cooldownKeys.slice(i, i + 500));
  }

  if (options.force) {
    await invalidateUgcTranslations(
      hashes.flatMap((hash) => uniqueTargets.map((lang) => ({ hash, lang })))
    );
  }

  const entries = await redis.lRange(TRANSLATION_JOB_LIST_KEY, 0, -1);
  const inQueue = new Set(entries.flatMap((entry) => queuedJobKeys(entry)));

  const fresh = new Map<string, TranslationJob>();
  for (const target of uniqueTargets) {
    const cached = options.force
      ? new Map<string, string>()
      : await lookupUgcTranslations(hashes, target);
    for (const hash of hashes) {
      if (cached.has(hash) || inQueue.has(translationCacheKey(hash, target))) continue;
      const job = fresh.get(hash);
      if (job) job.targets.push(target);
      else {
        const type = typeByHash.get(hash);
        fresh.set(hash, {
          hash,
          text: textByHash.get(hash) ?? '',
          targets: [target],
          ...(type ? { type } : {})
        });
      }
    }
  }

  if (fresh.size === 0) return 0;

  const available = Math.max(0, ADMIN_TRANSLATION_QUEUE_MAX_LENGTH - entries.length);
  if (available === 0) return 0;

  const jobs = [...fresh.values()].slice(0, available);
  await redis.rPush(
    TRANSLATION_JOB_LIST_KEY,
    jobs.map((job) => JSON.stringify(job))
  );
  console.log(
    `[UGCTranslate] Admin dispatched ${jobs.length} translation job(s) for [${uniqueTargets.join(', ')}]${options.force ? ' (force)' : ''}`
  );
  wakeTranslationDrain();
  return jobs.length;
};

/**
 * Batch sizing for `/v1/translate`. The Worker accepts up to 32 items per
 * request and reserves up to 20 free-API calls (40 with 1 retry each), so we
 * pack fresh short jobs within those bounds while keeping oversize (>900 chars)
 * and retrying jobs isolated so one slow/failing entry never stalls a batch.
 */
const TRANSLATION_BATCH_MAX_ITEMS = 20;
const TRANSLATION_BATCH_MAX_CHUNKS = 16;
/**
 * Entity-enriched jobs (`shop_name` / `shop_address`) may trigger up to one
 * Wikipedia lookup per distinct job inside the Worker (budgeted at <=6 per
 * invocation). Capping entity jobs per batch ensures every unknown mall gets
 * its lookup without bumping into Cloudflare's 50-subrequest limit.
 */
const TRANSLATION_ENTITY_BATCH_MAX_JOBS = 6;
const TRANSLATION_OVERSIZE_CHARS = 900;
const TRANSLATION_FREE_CHUNK_CHARS = 450;

const isEntityLookupType = (type?: UgcContentType): boolean =>
  type === 'shop_name' || type === 'shop_address';

const estimateFreeChunks = (text: string): number =>
  Math.max(1, Math.ceil(text.length / TRANSLATION_FREE_CHUNK_CHARS));

interface PlannedJob {
  job: TranslationJob;
  missingTargets: UgcLocale[];
}

/**
 * Resolve which targets of each candidate job are still absent from the
 * cache, using one batched lookup per distinct target locale.
 */
const findMissingTargets = async (jobs: TranslationJob[]): Promise<UgcLocale[][]> => {
  const byTarget = new Map<UgcLocale, Set<string>>();
  for (const job of jobs) {
    for (const target of job.targets) {
      const set = byTarget.get(target) ?? new Set<string>();
      set.add(job.hash);
      byTarget.set(target, set);
    }
  }
  const cachedByTarget = new Map<UgcLocale, Map<string, string>>();
  await Promise.all(
    [...byTarget.entries()].map(async ([target, hashes]) => {
      cachedByTarget.set(target, await lookupUgcTranslations([...hashes], target));
    })
  );
  return jobs.map((job) =>
    job.targets.filter((target) => !cachedByTarget.get(target)?.has(job.hash))
  );
};

/**
 * Run a batch of translation jobs in a single `/v1/translate` Worker call and
 * persist every resulting `(hash, target)` entry (including negative cache
 * hits and the detected ISO 639-1 `sourceLang`). Throws on incomplete or
 * failed Worker responses.
 */
const runUgcTranslationBatch = async (planned: PlannedJob[]): Promise<void> => {
  const typeByHash = new Map<string, UgcContentType>();
  const missingTypeHashes: string[] = [];
  for (const entry of planned) {
    if (entry.job.type) {
      typeByHash.set(entry.job.hash, entry.job.type);
    } else {
      missingTypeHashes.push(entry.job.hash);
    }
  }
  if (missingTypeHashes.length > 0) {
    try {
      const rows = await mongo
        .db()
        .collection<{ hash: string; type?: UgcContentType }>(ENTRIES_COLLECTION)
        .find({ hash: { $in: missingTypeHashes } }, { projection: { hash: 1, type: 1 } })
        .toArray();
      for (const row of rows) {
        if (row.type && !typeByHash.has(row.hash)) {
          typeByHash.set(row.hash, row.type);
        }
      }
    } catch (err) {
      console.warn('[UGCTranslate] Entry type lookup failed (proceeding without type):', err);
    }
  }

  const dispatch: { hash: string; target: UgcLocale; text: string; type?: UgcContentType }[] = [];
  for (const entry of planned) {
    const type = typeByHash.get(entry.job.hash);
    for (const target of entry.missingTargets) {
      dispatch.push({ hash: entry.job.hash, target, text: entry.job.text, type });
    }
  }
  if (dispatch.length === 0) return;

  const response = await callUgcAi<{
    results?: { lang: string; text: string | null }[];
    model: string;
    backendLabel?: string | null;
  }>('/v1/translate', {
    items: dispatch.map(({ text, target, type }) => ({
      text,
      target,
      ...(type ? { type, kind: ugcTypeKind(type) } : {})
    }))
  });
  await addUgcNeuronUsage(response?.neurons);

  const results = response?.results;
  // The Worker is length-preserving by contract; a short response would
  // silently negative-cache locales the Worker never answered.
  if (!results || !response?.model || results.length !== dispatch.length) {
    throw new Error('translate worker returned no/incomplete results');
  }
  const model = response.model;
  const backendLabel = response.backendLabel ?? undefined;

  await Promise.all(
    dispatch.map(({ hash, target }, index) => {
      const outcome = results[index];
      // `null` from the Worker = identity/untranslatable. Cache it as an empty
      // string (negative entry) so waiting clients settle as 'none' and this
      // hash:locale is never re-enqueued.
      return persistUgcTranslation(
        hash,
        target,
        outcome?.text ?? '',
        model,
        outcome?.lang,
        backendLabel
      );
    })
  );
  console.log(
    `[UGCTranslate] Batch done: ${planned.length} job(s), ${dispatch.length} item(s) via ${model}`
  );
};

/**
 * Handle a failed head job: drop with an hour-long cooldown once retries are
 * exhausted, otherwise rotate atomically to the tail so later jobs proceed.
 */
const failHeadTranslationJob = async (job: TranslationJob, err: unknown): Promise<void> => {
  const attempts = (job.attempts ?? 0) + 1;
  if (attempts >= TRANSLATION_JOB_MAX_ATTEMPTS) {
    console.error(
      `[UGCTranslate] Dropping job ${job.hash} after ${attempts} failed ticks (backend likely down)`
    );
    const cooldown = redis.multi().lPop(TRANSLATION_JOB_LIST_KEY);
    for (const target of job.targets) {
      cooldown.set(FAILED_KEY_PREFIX + translationCacheKey(job.hash, target), '1', {
        EX: FAILED_COOLDOWN_SECONDS
      });
    }
    await cooldown.exec();
    return;
  }
  console.error(`[UGCTranslate] Job failed (attempt ${attempts}):`, err);
  // Rotate the failing head to the tail so later jobs can proceed. Atomic, so
  // readers checking queue membership never see the job vanish mid-rotation.
  await redis
    .multi()
    .lPop(TRANSLATION_JOB_LIST_KEY)
    .rPush(TRANSLATION_JOB_LIST_KEY, JSON.stringify({ ...job, attempts } satisfies TranslationJob))
    .exec();
};

/**
 * Process queued translation jobs in batches. Jobs stay at the head of the
 * Redis list while in-flight and leave ONLY after their translations have been
 * persisted — preserving `queuedUgcTranslationKeys()` accuracy. When a
 * multi-job batch fails, each job in that prefix is retried individually so
 * one bad or oversize entry never penalizes healthy siblings.
 *
 * The Neuron budget deliberately does NOT gate this queue: both translation
 * backends are free (Index-Translate-9B via the official API / self-host), so
 * a heavy audit day must not stall translations. The budget still gates the
 * audit loop below.
 */
const TRANSLATION_JOB_MAX_ATTEMPTS = 20;

export const processUgcTranslationJobs = async (maxBatches = 20): Promise<number> => {
  if (!isUgcAiConfigured()) return 0;

  let processed = 0;
  try {
    const result = await withUgcQueueLock('translation', async (isLeaseValid) => {
      const initialLength = await redis.lLen(TRANSLATION_JOB_LIST_KEY);
      if (initialLength === 0) return 0;

      // Bound inspection to one pass over the queue snapshot (plus freshly added
      // items when batches succeed) so a queue containing only failing jobs
      // rotates once and yields to the 15s retry timer instead of busy-spinning.
      let inspected = 0;
      let batches = 0;
      let hadFailure = false;

      while (batches < maxBatches && isLeaseValid()) {
        if (hadFailure && inspected >= initialLength) break;

        const rawSlice = await redis.lRange(
          TRANSLATION_JOB_LIST_KEY,
          0,
          TRANSLATION_BATCH_MAX_ITEMS - 1
        );
        if (rawSlice.length === 0) break;

        // Drop malformed head entries before assembling a batch.
        let headJob: TranslationJob | null;
        try {
          headJob = JSON.parse(rawSlice[0]) as TranslationJob;
        } catch {
          headJob = null;
        }
        if (!headJob?.hash || !headJob.text || !Array.isArray(headJob.targets)) {
          if (!isLeaseValid()) break;
          await redis.lPop(TRANSLATION_JOB_LIST_KEY);
          inspected++;
          continue;
        }

        // Parse the contiguous valid prefix up to the batch window.
        const parsedJobs: TranslationJob[] = [];
        for (const raw of rawSlice) {
          try {
            const parsed = JSON.parse(raw) as TranslationJob;
            if (!parsed?.hash || !parsed.text || !Array.isArray(parsed.targets)) break;
            parsedJobs.push(parsed);
          } catch {
            break;
          }
        }

        const missingPerJob = await findMissingTargets(parsedJobs);

        // Pack a contiguous prefix starting at index 0.
        const batch: PlannedJob[] = [];
        let totalItems = 0;
        let totalChunks = 0;
        let entityJobs = 0;

        for (let i = 0; i < parsedJobs.length; i++) {
          const job = parsedJobs[i];
          const missingTargets = missingPerJob[i];

          // Already-cached job: include cleanly so it gets trimmed off the head.
          if (missingTargets.length === 0) {
            batch.push({ job, missingTargets });
            continue;
          }

          const isIsolated =
            job.text.length > TRANSLATION_OVERSIZE_CHARS || (job.attempts ?? 0) > 0;
          const isEntityJob = isEntityLookupType(job.type);
          const jobItems = missingTargets.length;
          const jobChunks = estimateFreeChunks(job.text) * jobItems;

          if (isIsolated) {
            if (batch.some((entry) => entry.missingTargets.length > 0)) break;
            batch.push({ job, missingTargets });
            totalItems += jobItems;
            break;
          }

          if (
            batch.some((entry) => entry.missingTargets.length > 0) &&
            (totalItems + jobItems > TRANSLATION_BATCH_MAX_ITEMS ||
              totalChunks + jobChunks > TRANSLATION_BATCH_MAX_CHUNKS ||
              (isEntityJob && entityJobs + 1 > TRANSLATION_ENTITY_BATCH_MAX_JOBS))
          ) {
            break;
          }

          batch.push({ job, missingTargets });
          totalItems += jobItems;
          totalChunks += jobChunks;
          if (isEntityJob) entityJobs++;
        }

        const takeCount = batch.length;
        if (takeCount === 0 || !isLeaseValid()) break;

        // Fast path: every job in the prefix was already satisfied in cache.
        if (totalItems === 0) {
          await redis.lTrim(TRANSLATION_JOB_LIST_KEY, takeCount, -1);
          inspected += takeCount;
          continue;
        }

        batches++;
        try {
          await runUgcTranslationBatch(batch);
          if (!isLeaseValid()) {
            console.warn('[UGCTranslate] Lease lost before queue trim; aborting pass');
            break;
          }
          await redis.lTrim(TRANSLATION_JOB_LIST_KEY, takeCount, -1);
          await recordUgcThroughput('translation', takeCount);
          processed += takeCount;
          inspected += takeCount;
        } catch (batchErr) {
          if (!isLeaseValid()) {
            console.warn('[UGCTranslate] Lease lost during batch error recovery; aborting pass');
            break;
          }
          if (takeCount === 1) {
            await failHeadTranslationJob(batch[0].job, batchErr);
            hadFailure = true;
            inspected += 1;
            continue;
          }

          // Isolate the failing item(s) within a multi-job batch so healthy
          // siblings still land without bumping their retry counters.
          console.warn(
            `[UGCTranslate] Batch of ${takeCount} failed; falling back to per-job execution:`,
            batchErr
          );
          for (const entry of batch) {
            if (!isLeaseValid()) break;
            if (entry.missingTargets.length === 0) {
              await redis.lPop(TRANSLATION_JOB_LIST_KEY);
              inspected++;
              continue;
            }
            try {
              await runUgcTranslationBatch([entry]);
              if (!isLeaseValid()) break;
              await redis.lPop(TRANSLATION_JOB_LIST_KEY);
              await recordUgcThroughput('translation', 1);
              processed++;
            } catch (itemErr) {
              if (!isLeaseValid()) break;
              await failHeadTranslationJob(entry.job, itemErr);
              hadFailure = true;
            }
            inspected++;
          }
        }
      }
      return processed;
    });
    return result ?? 0;
  } catch (err) {
    console.error('[UGCTranslate] Failed to drain jobs:', err);
  }
  return processed;
};

/**
 * Drain the durable Tier-1 audit queue in batches, grouped by content type.
 *
 * Free-tier OpenRouter is billed per request, so we (1) coalesce briefly when
 * the queue is feeding slowly (a lone job waits a moment for siblings), then
 * (2) group by `type`/`kind` and issue ONE Worker round-trip per group —
 * homogeneous prompts keep the judge accurate and one request covers up to
 * MAX_AUDIT_BATCH texts.
 *
 * Jobs are LPOP'd as a batch and only stay gone after every verdict has been
 * written to Mongo; a failing group is RPUSH'd back to the tail and retried
 * on a later tick. Returns the number of jobs fully completed.
 */
const AUDIT_JOB_BATCH = 30;
/** If the first pull is tiny, wait this long for more jobs before judging. */
const AUDIT_COALESCE_MS = 2_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const pullAuditJobs = async (
  max: number
): Promise<{ jobs: UgcAuditJob[]; raws: Map<string, string> }> => {
  const jobs: UgcAuditJob[] = [];
  const raws = new Map<string, string>();
  for (let i = 0; i < max; i++) {
    const raw = await redis.lPop(AUDIT_JOB_LIST_KEY);
    if (raw == null) break;
    try {
      const job = JSON.parse(raw) as UgcAuditJob;
      if (job?.hash && job.text) {
        jobs.push(job);
        raws.set(job.hash, raw);
      }
    } catch {
      // Malformed — drop.
    }
  }
  return { jobs, raws };
};

export const processUgcAuditJobs = async (limit = AUDIT_JOB_BATCH): Promise<number> => {
  if (!isUgcAiConfigured()) return 0;
  if (await isUgcNeuronBudgetExhausted()) return 0;

  let processed = 0;
  try {
    const result = await withUgcQueueLock('audit', async (isLeaseValid) => {
      // Coalesce: a single trailing job waits briefly so a burst of submits
      // lands in one request instead of N size-1 calls.
      const firstPull = await pullAuditJobs(limit);
      let jobs = firstPull.jobs;
      const raws = firstPull.raws;
      if (jobs.length > 0 && jobs.length < limit && isLeaseValid()) {
        await sleep(AUDIT_COALESCE_MS);
        const more = await pullAuditJobs(limit - jobs.length);
        jobs = jobs.concat(more.jobs);
        for (const [hash, raw] of more.raws) raws.set(hash, raw);
      }
      if (jobs.length === 0) return 0;

      // Group by precise content type (fallback kind) — one model call per group.
      const groups = new Map<string, UgcAuditJob[]>();
      for (const job of jobs) {
        const key = job.type ?? job.kind ?? '';
        const list = groups.get(key);
        if (list) list.push(job);
        else groups.set(key, [job]);
      }

      for (const [typeKey, group] of groups) {
        // Cap each request at the Worker's batch limit; leftovers go again.
        for (let offset = 0; offset < group.length; offset += AUDIT_JOB_BATCH) {
          const chunk = group.slice(offset, offset + AUDIT_JOB_BATCH);
          try {
            console.log(`[UGCAudit] batch type=${typeKey || '-'} n=${chunk.length}`);
            await runUgcAuditJobs(chunk);
            await recordUgcThroughput('audit', chunk.length);
            processed += chunk.length;
          } catch (err) {
            console.error(`[UGCAudit] Batch failed (type=${typeKey}); returning to tail:`, err);
            const rawsBack = chunk.map((job) => raws.get(job.hash)).filter((r): r is string => !!r);
            if (rawsBack.length > 0) await redis.rPush(AUDIT_JOB_LIST_KEY, rawsBack);
            // Skip remaining chunks of this group; try other types next tick.
            break;
          }
        }
      }
      return processed;
    });
    return result ?? 0;
  } catch (err: unknown) {
    console.error('[UGCAudit] Failed to drain audit jobs:', err);
  }
  return processed;
};

/** Tick interval for the background UGC job loop (both queues). */
const UGC_JOB_INTERVAL_MS = 15_000;

/**
 * Repair Mongo↔Redis drift: entries stuck at `queued` whose job vanished from
 * Redis (restart / FLUSHDB) would otherwise never be judged. Re-enqueues one
 * job per distinct hash that still has no cached verdict and is not already
 * in the Redis queue.
 */
export const reconcileStuckAuditJobs = async (limit = 200): Promise<number> => {
  if (!isUgcAiConfigured()) return 0;
  try {
    await ensureConnected();
    const db = mongo.db();
    const stuck = await db
      .collection(ENTRIES_COLLECTION)
      .aggregate<{ _id: string; type: UgcContentType; refId: string; text: string }>([
        { $match: { auditStatus: 'queued' } },
        {
          $group: {
            _id: '$hash',
            type: { $first: '$type' },
            refId: { $first: '$refId' },
            text: { $first: '$text' }
          }
        },
        { $limit: limit }
      ])
      .toArray();
    if (stuck.length === 0) return 0;

    const hashes = stuck.map((row) => row._id);
    const judged = await db
      .collection<{ _id: string }>(AUDITS_COLLECTION)
      .find({ _id: { $in: hashes } }, { projection: { _id: 1 } })
      .toArray();
    const judgedSet = new Set(judged.map((row) => row._id));

    const queuedRaws = await redis.lRange(AUDIT_JOB_LIST_KEY, 0, -1);
    const inRedis = new Set<string>();
    for (const raw of queuedRaws) {
      try {
        inRedis.add((JSON.parse(raw) as UgcAuditJob).hash);
      } catch {
        /* ignore */
      }
    }

    const orphaned = stuck
      .filter((row) => !judgedSet.has(row._id) && !inRedis.has(row._id))
      .map((row) => ({
        hash: row._id,
        kind: ugcTypeKind(row.type),
        refId: row.refId,
        text: row.text,
        type: row.type
      }));
    if (orphaned.length === 0) return 0;

    const requeued = await dispatchUgcAuditJobs(orphaned);
    if (requeued > 0) {
      console.log(`[UGCAudit] Reconciler re-enqueued ${requeued} stuck job(s)`);
    }
    return requeued;
  } catch (err) {
    console.error('[UGCAudit] Reconcile failed:', err);
    return 0;
  }
};

/**
 * Single entry point for the background UGC job loops — translation and
 * Tier-1 moderation run as independent single-flight loops so a slow
 * translation never delays moderation (and vice versa).
 *
 * Translation is event-driven: `enqueueUgcTranslations` wakes the drain loop
 * after a brief coalesce window so bursts from one page load batch together,
 * backed by the 15s interval for retries and external producers.
 */
const UGC_JOBS_STARTED = Symbol.for('nearcade.ugc.jobsStarted');
const UGC_JOBS_CLEANUP = Symbol.for('nearcade.ugc.jobsCleanup');
const UGC_TRANSLATION_WAKE = Symbol.for('nearcade.ugc.translationWake');
/** Coalesce bursts of reader misses on the same page into one Worker batch. */
const TRANSLATION_WAKE_COALESCE_MS = 150;

type UgcGlobalRegistry = typeof globalThis & {
  [UGC_JOBS_STARTED]?: boolean;
  [UGC_JOBS_CLEANUP]?: () => void;
  [UGC_TRANSLATION_WAKE]?: () => void;
};

let translationRunning = false;
let translationWakeQueued = false;
let translationWakeTimer: ReturnType<typeof setTimeout> | null = null;

const runTranslationDrain = async (): Promise<void> => {
  if (translationRunning) {
    translationWakeQueued = true;
    return;
  }
  translationRunning = true;
  try {
    do {
      translationWakeQueued = false;
      try {
        await processUgcTranslationJobs();
      } catch (err) {
        // Never let the job loop take down the process.
        console.error('[UGCTranslate] Background loop error:', err);
      }
    } while (translationWakeQueued);
  } finally {
    translationRunning = false;
  }
};

const scheduleTranslationWake = (): void => {
  if (translationRunning) {
    translationWakeQueued = true;
    return;
  }
  if (translationWakeTimer) return;
  translationWakeTimer = setTimeout(() => {
    translationWakeTimer = null;
    void runTranslationDrain();
  }, TRANSLATION_WAKE_COALESCE_MS);
  if (typeof translationWakeTimer.unref === 'function') translationWakeTimer.unref();
};

const wakeTranslationDrain = (): void => {
  const registry = globalThis as UgcGlobalRegistry;
  registry[UGC_TRANSLATION_WAKE] = scheduleTranslationWake;
  scheduleTranslationWake();
};

export const startUgcBackgroundJobs = (): void => {
  // Dev re-runs server init on HMR; replace prior timers if already started.
  const registry = globalThis as UgcGlobalRegistry;
  if (registry[UGC_JOBS_STARTED] && !registry[UGC_JOBS_CLEANUP]) {
    registry[UGC_TRANSLATION_WAKE] = scheduleTranslationWake;
    return;
  }
  registry[UGC_JOBS_CLEANUP]?.();
  registry[UGC_JOBS_STARTED] = true;

  // --- Audit loop (independent single-flight) ---
  let auditTicks = 0;
  let auditRunning = false;
  const runAuditTick = async (): Promise<void> => {
    if (auditRunning) return;
    auditRunning = true;
    try {
      // Every ~2 minutes, repair Mongo `queued` rows whose Redis jobs were lost.
      if (auditTicks % 8 === 0) {
        try {
          await reconcileStuckAuditJobs();
        } catch (err) {
          console.error('[UGCAudit] Reconcile loop error:', err);
        }
      }
      auditTicks++;
      try {
        await processUgcAuditJobs();
      } catch (err) {
        console.error('[UGCAudit] Background loop error:', err);
      }
    } finally {
      auditRunning = false;
    }
  };

  registry[UGC_TRANSLATION_WAKE] = scheduleTranslationWake;

  void runAuditTick();
  void runTranslationDrain();
  const auditTimer = setInterval(() => void runAuditTick(), UGC_JOB_INTERVAL_MS);
  if (typeof auditTimer.unref === 'function') auditTimer.unref();
  const translationTimer = setInterval(() => void runTranslationDrain(), UGC_JOB_INTERVAL_MS);
  if (typeof translationTimer.unref === 'function') translationTimer.unref();

  registry[UGC_JOBS_CLEANUP] = () => {
    clearInterval(auditTimer);
    clearInterval(translationTimer);
  };
};
