import { getLocale } from '$lib/paraglide/runtime';
import { orpc } from '$lib/api/client';
import { resolve } from '$app/paths';
import { showBanner } from '$lib/notifications/banner.svelte';
import { toast, dismissToast } from '$lib/notifications/toast.svelte';
import { m } from '$lib/paraglide/messages';
import { normalizeUgcText, translationCacheKey, ugcTextHash } from './hash';
import { UGC_LOCALES, type UgcLocale } from './types';
import { UGC_TRANSLATION_ENABLED } from '$lib/constants';

/**
 * Browser half of the read path. Translation is strictly opt-in: only fields
 * the user enabled in settings are fetched, and the source language is never
 * assumed — the Worker decides what has a cached translation; misses simply
 * keep the original text.
 *
 * Realtime: when a hash misses the cache and the client supplied its source
 * text, the server enqueues a background translation job. The client then
 * polls `/api/ugc/translations` for its pending keys and swaps the finished
 * translation into view with a fade.
 */

interface PendingRequest {
  hash: string;
  locale: UgcLocale;
  /** Source text — sent along so the server can enqueue work on a miss. */
  text: string;
}

interface InflightEntry {
  promise: Promise<UgcTranslationStatus>;
  settle: (value: UgcTranslationStatus) => void;
}

export interface UgcPreferences {
  loggedIn: boolean;
  /** True once the user has saved the translation settings page. */
  configured: boolean;
  /** Opted-in translation fields; empty means translate nothing. */
  fields: Set<string>;
  /** True when the first-visit invitation was permanently dismissed. */
  promptDismissed: boolean;
}

/**
 * Result of resolving a UGC snippet's translation.
 *  - 'cached'   — a translation was found and returned in `text`.
 *  - 'pending'  — no translation yet; the server has it queued; polling will
 *                 deliver it to `onUgcTranslated` listeners.
 *  - 'none'     — not eligible (signed out / field not opted in / over-long)
 *                 or no translation is coming. Keep the original.
 */
export type UgcTranslationStatus =
  | { state: 'cached'; text: string }
  | { state: 'pending'; hash: string; locale: UgcLocale }
  | { state: 'none' };

let preferences: Promise<UgcPreferences> | null = null;
let resolvedPreferences: UgcPreferences | null = null;
const inflight = new Map<string, InflightEntry>();
/**
 * Session-resolved translations (positive entries only). Components are
 * frequently re-created (map popups, keyed lists, filter changes) — without
 * this cache every re-mount would flash the original text for a round-trip
 * before the swap-in re-landed.
 */
const resolvedCache = new Map<string, string>();
/**
 * Synchronous text-keyed mirror (`${locale}\0${normalized}`) so imperative
 * consumers (e.g. map popups) can paint cached translations on frame 0 without
 * awaiting WebCrypto hashing.
 */
const resolvedByText = new Map<string, string>();
/** Reverse index from `hash:locale` → normalized text for pending-to-resolved caching. */
const normalizedByKey = new Map<string, string>();
let queue: PendingRequest[] = [];
let flushScheduled = false;
let promptShown = false;

/** Hash:locale keys the client is currently waiting on (for the pending toast). */
const pendingKeys = new Set<string>();
let pendingToastId: number | null = null;

/** Per-key translated-event listeners (components that want a fade-in). */
const translatedListeners = new Map<string, Set<(text: string) => void>>();

/** Fetch (once) the signed-in user's translation preferences. */
export const ensureUgcPreferences = (): Promise<UgcPreferences> => {
  preferences ??= (async () => {
    try {
      const data = await orpc.ugc.getPreferences({});
      resolvedPreferences = {
        loggedIn: data.loggedIn,
        configured: data.configured,
        fields: new Set(data.fields),
        promptDismissed: data.promptDismissed
      };
      return resolvedPreferences;
    } catch (err) {
      // The preferences say whether the user opted in. A failure to read them
      // must not be mistaken for "not opted in" — the fallback below is what
      // the caller sees either way, so the failure is logged to keep an
      // outage distinguishable from a feature that is switched off.
      console.error('Failed to load UGC translation preferences:', err);
      resolvedPreferences = {
        loggedIn: false,
        configured: false,
        fields: new Set<string>(),
        promptDismissed: false
      };
      return resolvedPreferences;
    }
  })();
  return preferences;
};

/** Forces the next `ensureUgcPreferences` to refetch (after saving settings). */
export const resetUgcPreferencesCache = (): void => {
  preferences = null;
  resolvedPreferences = null;
};

const persistPromptDismissal = async (): Promise<void> => {
  try {
    await orpc.ugc.updatePreferences({ promptDismissed: true });
  } catch (err) {
    console.error('Failed to persist translation prompt dismissal:', err);
  }
};

/**
 * First-visit invitation: shown once for signed-in users who have never
 * adjusted auto-translation, whenever they land on a page that renders
 * translatable UGC.
 */
const maybeShowTranslationPrompt = async (): Promise<void> => {
  // Site-wide switch — no invitation while off (see constants.ts).
  if (!UGC_TRANSLATION_ENABLED) return;
  if (promptShown) return;
  const prefs = await ensureUgcPreferences();
  if (!prefs.loggedIn || prefs.configured || prefs.promptDismissed) return;

  promptShown = true;
  showBanner({
    id: 'ugc-translation-prompt',
    type: 'info',
    icon: 'fa-language',
    message: m.ai_translations_available(),
    actions: [
      { label: m.go_to_settings(), href: resolve('/(main)/settings/localization') },
      {
        label: m.dont_show_again(),
        onClick: () => {
          void persistPromptDismissal();
        }
      }
    ],
    onDismiss: () => {
      // Closing via ✕ counts as opting out of the prompt as well.
      void persistPromptDismissal();
    }
  });
};

/**
 * Public entry point for the first-visit prompt. Pages that render
 * server-attached translations directly (no `<T>` / `watchUgcText` call on
 * the client, e.g. the shop detail page) call this so the invitation still
 * appears for logged-in users who haven't configured translation.
 * No-op when the prompt already showed this session or isn't applicable.
 */
export const maybeShowUgcTranslationPrompt = (): void => {
  void maybeShowTranslationPrompt();
};

// --- pending toast ---

const showPendingToast = (): void => {
  if (pendingToastId !== null) return;
  // Info toast, no auto-dismiss while pending; dismisses when all resolve.
  pendingToastId = toast(m.ugc_translating_in_progress(), {
    type: 'info',
    icon: 'fa-language',
    // 0 = stay until dismissed; we dismiss it explicitly.
    duration: 0
  });
};

const hidePendingToast = (): void => {
  if (pendingToastId === null) return;
  dismissToast(pendingToastId);
  pendingToastId = null;
};

const maybeRefreshPendingToast = (): void => {
  if (pendingKeys.size > 0) {
    showPendingToast();
  } else {
    hidePendingToast();
  }
};

// --- polling ---

/** Notify listeners of a freshly-arrived translation. */
const notifyTranslated = (key: string, text: string): void => {
  const listeners = translatedListeners.get(key);
  if (listeners) {
    for (const listener of listeners) listener(text);
  }
};

const rememberResolved = (key: string, text: string): void => {
  resolvedCache.set(key, text);
  const normalized = normalizedByKey.get(key);
  if (normalized) {
    const { locale } = splitKey(key);
    resolvedByText.set(`${locale}\0${normalized}`, text);
  }
};

/** Pop pending state and refresh the toast when a key's wait ends. */
const settleKey = (key: string, text?: string): void => {
  pollMisses.delete(key);
  if (!pendingKeys.delete(key)) return;
  if (text) {
    rememberResolved(key, text);
    notifyTranslated(key, text);
  } else {
    translatedListeners.delete(key);
  }
  maybeRefreshPendingToast();
};

const splitKey = (key: string): { hash: string; locale: string } => {
  const separator = key.lastIndexOf(':');
  return { hash: key.slice(0, separator), locale: key.slice(separator + 1) };
};

/**
 * Safety net on top of the server's queue report: consecutive poll rounds a
 * key may stay pending before being given up on. Generous by design — a cold
 * self-host backend adds a wake + load minute before its first translation
 * lands, and fast initial rounds must not abandon real work.
 */
const POLL_GIVE_UP_ROUNDS = 60;
/** Fast initial ramp for near-realtime batches, settling to 5s for slow jobs. */
const POLL_DELAYS_MS = [1_000, 1_500, 2_000, 3_000, 5_000] as const;
const pollMisses = new Map<string, number>();
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let pollStep = 0;
let polling = false;

/**
 * Re-query the server for still-pending keys. A key settles as soon as its
 * translation arrives or the server stops reporting it as queued (the job
 * finished without a translation or was dropped). Request failures only
 * count towards the give-up cap.
 */
const pollPendingHashes = async (): Promise<void> => {
  if (pendingKeys.size === 0) {
    pollMisses.clear();
    stopPolling();
    return;
  }
  if (polling) return;
  polling = true;
  try {
    const byLocale = new Map<UgcLocale, Set<string>>();
    for (const key of pendingKeys) {
      const { hash, locale } = splitKey(key);
      if (!(UGC_LOCALES as readonly string[]).includes(locale)) {
        settleKey(key);
        continue;
      }
      const set = byLocale.get(locale as UgcLocale) ?? new Set<string>();
      set.add(hash);
      byLocale.set(locale as UgcLocale, set);
    }

    const { resolved, pending, failed } = await requestTranslationsFromServer(byLocale, new Map());
    for (const key of [...pendingKeys]) {
      const text = resolved.get(key);
      if (text) {
        settleKey(key, text);
        continue;
      }
      if (!failed.has(key) && !pending.has(key)) {
        settleKey(key);
        continue;
      }
      const misses = (pollMisses.get(key) ?? 0) + 1;
      pollMisses.set(key, misses);
      if (misses >= POLL_GIVE_UP_ROUNDS) settleKey(key);
    }
  } finally {
    polling = false;
  }
  if (pendingKeys.size === 0) {
    stopPolling();
  } else {
    pollStep = Math.min(pollStep + 1, POLL_DELAYS_MS.length - 1);
    scheduleNextPoll();
  }
};

const scheduleNextPoll = (): void => {
  if (pollTimer !== null) return;
  const delay = POLL_DELAYS_MS[pollStep] ?? 5_000;
  pollTimer = setTimeout(() => {
    pollTimer = null;
    void pollPendingHashes();
  }, delay);
};

const startPolling = (resetRamp = false): void => {
  if (resetRamp) {
    pollStep = 0;
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }
  if (!polling) scheduleNextPoll();
};

const stopPolling = (): void => {
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  pollStep = 0;
};

// --- request layer ---

/** Matches `ugcTranslationsRequestSchema.hashes.max(64)` on the server. */
const MAX_HASHES_PER_REQUEST = 64;

interface ServerTranslations {
  /** `hash:locale` → translation. */
  resolved: Map<string, string>;
  /** `hash:locale` keys the server reports as queued for translation. */
  pending: Set<string>;
  /** `hash:locale` keys whose request failed — their misses say nothing. */
  failed: Set<string>;
}

const requestTranslationsFromServer = async (
  byLocale: Map<UgcLocale, Set<string>>,
  sourceByHash: Map<string, string>
): Promise<ServerTranslations> => {
  const result: ServerTranslations = { resolved: new Map(), pending: new Set(), failed: new Set() };
  const chunks: { locale: UgcLocale; hashes: string[] }[] = [];
  for (const [locale, hashes] of byLocale) {
    const list = [...hashes];
    for (let offset = 0; offset < list.length; offset += MAX_HASHES_PER_REQUEST) {
      chunks.push({ locale, hashes: list.slice(offset, offset + MAX_HASHES_PER_REQUEST) });
    }
  }
  await Promise.all(
    chunks.map(async ({ locale, hashes }) => {
      try {
        // Attach source texts so the server can enqueue work on a miss.
        const sources: Record<string, string> = {};
        for (const hash of hashes) {
          const source = sourceByHash.get(hash);
          if (source) sources[hash] = source;
        }

        const data = await orpc.ugc.translations({
          hashes,
          lang: locale,
          ...(Object.keys(sources).length > 0 ? { sources } : {})
        });
        for (const [hash, text] of Object.entries(data.translations)) {
          if (text) result.resolved.set(translationCacheKey(hash, locale), text);
        }
        for (const hash of data.pending) result.pending.add(translationCacheKey(hash, locale));
      } catch (err) {
        for (const hash of hashes) result.failed.add(translationCacheKey(hash, locale));
        console.error('Failed to load UGC translations:', err);
      }
    })
  );
  return result;
};

const flushQueue = async (): Promise<void> => {
  flushScheduled = false;
  const batch = queue;
  queue = [];

  const byLocale = new Map<UgcLocale, Set<string>>();
  const sourceByHash = new Map<string, string>();
  for (const request of batch) {
    const hashes = byLocale.get(request.locale) ?? new Set<string>();
    hashes.add(request.hash);
    byLocale.set(request.locale, hashes);
    sourceByHash.set(request.hash, request.text);
  }

  const { resolved, pending } = await requestTranslationsFromServer(byLocale, sourceByHash);
  for (const { hash, locale } of batch) {
    const key = translationCacheKey(hash, locale);
    const entry = inflight.get(key);
    if (!entry) continue;
    inflight.delete(key);
    const text = resolved.get(key);
    if (text) {
      rememberResolved(key, text);
      entry.settle({ state: 'cached', text });
    } else if (pending.has(key)) {
      const isNew = !pendingKeys.has(key);
      pendingKeys.add(key);
      startPolling(isNew);
      maybeRefreshPendingToast();
      entry.settle({ state: 'pending', hash, locale });
    } else {
      entry.settle({ state: 'none' });
    }
  }
};

/** Longest source the translations endpoint accepts per hash. */
const MAX_SOURCE_LENGTH = 4000;

/**
 * Resolve a UGC snippet's translation, issuing background work on a miss.
 *
 * @returns a `UgcTranslationStatus`:
 *   - `{state:'cached', text}` — translation found.
 *   - `{state:'pending', hash, locale}` — queued on the server; watch
 *     `onUgcTranslated(key, cb)` (key = `hash:locale`) for the fade-in.
 *   - `{state:'none'}` — not eligible or no translation coming; keep the
 *     original.
 */
export const resolveUgcTextState = async (
  text: string,
  field: string,
  locale: UgcLocale = getLocale() as UgcLocale
): Promise<UgcTranslationStatus> => {
  if (!(UGC_LOCALES as readonly string[]).includes(locale)) return { state: 'none' };

  // Site-wide switch — render the original text and skip every
  // fetch/prompt/toast while off (see constants.ts).
  if (!UGC_TRANSLATION_ENABLED) return { state: 'none' };

  const normalized = normalizeUgcText(text);
  if (!normalized || normalized.length > MAX_SOURCE_LENGTH) return { state: 'none' };

  const prefs = await ensureUgcPreferences();
  // Opt-in only: signed-in users choose which fields get translated, and the
  // prompt invites everyone who has never configured it.
  if (!prefs.loggedIn || !prefs.fields.has(field)) {
    void maybeShowTranslationPrompt();
    return { state: 'none' };
  }

  const hash = await ugcTextHash(normalized);
  const key = translationCacheKey(hash, locale);
  normalizedByKey.set(key, normalized);

  // Session cache: re-mounted components resolve synchronously instead of
  // flashing the original text for a round-trip.
  const memo = resolvedCache.get(key);
  if (memo !== undefined) {
    resolvedByText.set(`${locale}\0${normalized}`, memo);
    return { state: 'cached', text: memo };
  }
  if (pendingKeys.has(key)) return { state: 'pending', hash, locale };

  const existing = inflight.get(key);
  if (existing) return existing.promise;

  let settle!: (value: UgcTranslationStatus) => void;
  const promise = new Promise<UgcTranslationStatus>((resolvePromise) => {
    settle = resolvePromise;
  });
  inflight.set(key, { promise, settle });
  // The raw text keeps its line breaks for the translator; it hashes the same
  // as the normalized form. Over-long raw text falls back to the latter.
  const source = text.trim();
  queue.push({ hash, locale, text: source.length <= MAX_SOURCE_LENGTH ? source : normalized });

  if (!flushScheduled) {
    flushScheduled = true;
    setTimeout(() => void flushQueue(), 0);
  }
  return promise;
};

/**
 * Synchronous peek into the session translation cache. Returns the cached
 * translation immediately when preferences are already loaded, the field is
 * opted in, and the text has resolved this session; otherwise `null`.
 */
export const peekUgcTranslation = (
  text: string,
  field: string,
  locale: UgcLocale = getLocale() as UgcLocale
): string | null => {
  if (!UGC_TRANSLATION_ENABLED) return null;
  if (!(UGC_LOCALES as readonly string[]).includes(locale)) return null;
  if (!resolvedPreferences?.loggedIn || !resolvedPreferences.fields.has(field)) return null;
  const normalized = normalizeUgcText(text);
  if (!normalized) return null;
  return resolvedByText.get(`${locale}\0${normalized}`) ?? null;
};

/**
 * Deliver the translation of `text` to `onText` once it is available —
 * immediately when cached, or when a queued job lands. For imperative DOM
 * consumers that have no component lifecycle; the listener detaches itself
 * after delivery. Returns a cancel fn.
 */
export const watchUgcText = (
  text: string,
  field: string,
  onText: (translated: string) => void,
  locale: UgcLocale = getLocale() as UgcLocale
): (() => void) => {
  const cached = peekUgcTranslation(text, field, locale);
  if (cached) {
    onText(cached);
    return () => {};
  }
  let cancelled = false;
  let unsubscribe: (() => void) | null = null;
  void resolveUgcTextState(text, field, locale).then((status) => {
    if (cancelled) return;
    if (status.state === 'cached') {
      onText(status.text);
    } else if (status.state === 'pending') {
      unsubscribe = onUgcTranslated(translationCacheKey(status.hash, status.locale), (result) => {
        unsubscribe?.();
        if (!cancelled && result) onText(result);
      });
    }
  });
  return () => {
    cancelled = true;
    unsubscribe?.();
  };
};

/**
 * Register a listener for a translation arriving. `key` is `hash:locale`
 * (from `resolveUgcTextState`'s `pending` state). Returns an unsubscribe fn.
 * Components call this to fade in the translated text when it lands.
 */
export const onUgcTranslated = (key: string, listener: (text: string) => void): (() => void) => {
  let listeners = translatedListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    translatedListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) translatedListeners.delete(key);
  };
};

/** Reset per-session state (called on navigation teardown if needed). */
export const resetUgcClientState = (): void => {
  pendingKeys.clear();
  pollMisses.clear();
  stopPolling();
  hidePendingToast();
};
