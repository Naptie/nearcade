import { error, fail } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import mongo from '$lib/db/index.server';
import { m } from '$lib/paraglide/messages';
import { ENTRIES_COLLECTION } from '$lib/ugc/entries.server';
import { invalidateUgcTranslation } from '$lib/ugc/translate.server';
import { buildUgcHref, loadUgcHashSummary } from '$lib/ugc/admin.server';
import { parsePageParam } from '$lib/admin/list-state';
import type {
  UgcContentType,
  UgcEntryAuditStatus,
  UgcEntryRecord,
  UgcHashSummary,
  UgcLocale
} from '$lib/ugc/types';
import { UGC_LOCALES } from '$lib/ugc/types';
import type { Actions } from './$types';

const HASH_RE = /^[0-9a-f]{64}$/;

/** Preview length per occurrence — search/full text stays server-side. */
const PREVIEW_MAX = 600;
const PAGE_SIZE = 50;

export interface UgcOccurrenceItem {
  _id: string;
  type: UgcContentType;
  key?: string;
  refId: string;
  auditStatus: UgcEntryAuditStatus;
  auditSource?: string | null;
  auditReason?: string | null;
  auditScore?: number | null;
  auditModel?: string | null;
  authorName: string | null;
  preview: string | null;
  createdAt: string;
  updatedAt: string;
  href: string | null;
}

/**
 * Hash details page — one content hash, listing every occurrence (the
 * specific entity + field rows carrying this text) with hash-level actions
 * on top and occurrence-level actions per row.
 */
export const load: PageServerLoad = async ({ params, url }) => {
  const hash = (params.hash ?? '').toLowerCase();
  if (!HASH_RE.test(hash)) {
    error(404, m.admin_ugc_hash_not_found());
  }

  const db = mongo.db();
  const collection = db.collection<UgcEntryRecord>(ENTRIES_COLLECTION);
  const summary: UgcHashSummary | null = await loadUgcHashSummary(hash);
  if (!summary) {
    error(404, m.admin_ugc_hash_not_found());
  }

  const currentPage = parsePageParam(url);
  const skip = (currentPage - 1) * PAGE_SIZE;

  const records = await collection
    .find({ hash })
    .sort({ updatedAt: -1, _id: 1 })
    .skip(skip)
    .limit(PAGE_SIZE + 1)
    .toArray();
  const hasMore = records.length > PAGE_SIZE;
  if (hasMore) records.pop();

  const occurrences: UgcOccurrenceItem[] = [];
  for (const record of records) {
    occurrences.push({
      _id: record._id,
      type: record.type,
      key: record.key,
      refId: record.refId,
      auditStatus: record.auditStatus,
      auditSource: record.auditSource ?? null,
      auditReason: record.auditReason ?? null,
      auditScore: typeof record.auditScore === 'number' ? record.auditScore : null,
      auditModel:
        typeof record.auditModel === 'string' && record.auditModel ? record.auditModel : null,
      authorName: record.authorName,
      preview: record.text.slice(0, PREVIEW_MAX),
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
      href: await buildUgcHref(db, record)
    });
  }

  const translationRows = await db
    .collection<{
      _id: string;
      lang: string;
      sourceLang?: string;
      model: string;
      backendLabel?: string;
      text: string;
      updatedAt: Date;
    }>('ugc_translations')
    .find({ hash })
    .sort({ lang: 1 })
    .toArray();

  const translations = translationRows.map((row) => ({
    lang: row.lang as UgcLocale,
    sourceLang: typeof row.sourceLang === 'string' && row.sourceLang ? row.sourceLang : null,
    model: row.model,
    backendLabel:
      typeof row.backendLabel === 'string' && row.backendLabel ? row.backendLabel : null,
    text: row.text,
    updatedAt: row.updatedAt.toISOString()
  }));
  const detectedSourceLang = translations.find((row) => row.sourceLang)?.sourceLang ?? null;

  return {
    hash,
    summary,
    occurrences,
    currentPage,
    hasMore,
    translations,
    detectedSourceLang
  };
};

/**
 * Cached translations for this hash, per language. Invalidation is a soft
 * delete: the nearcade loaders enqueue on cache miss, so the next reader
 * request re-translates the entry automatically.
 */
export const actions: Actions = {
  invalidate: async ({ params, request, locals }) => {
    const hash = (params.hash ?? '').toLowerCase();
    if (!HASH_RE.test(hash)) return fail(404, { message: m.admin_ugc_hash_not_found() });

    // Page renders are gated by the admin layout, but actions bypass loads —
    // re-verify the caller can mutate moderation-adjacent state.
    const userType = locals.session?.user?.userType;
    if (userType !== 'site_admin' && userType !== 'developer') {
      return fail(403, { message: m.unauthorized() });
    }

    const form = await request.formData();
    const lang = String(form.get('lang') || '');
    if (!(UGC_LOCALES as readonly string[]).includes(lang as UgcLocale)) {
      return fail(400, { message: 'invalid language' });
    }

    try {
      await invalidateUgcTranslation(hash, lang as UgcLocale);
    } catch (err) {
      console.error('[admin:ugc-hash] invalidate failed:', err);
      return fail(500, { message: m.internal_server_error() });
    }
    return { success: true };
  },

  invalidateAll: async ({ params, locals }) => {
    const hash = (params.hash ?? '').toLowerCase();
    if (!HASH_RE.test(hash)) return fail(404, { message: m.admin_ugc_hash_not_found() });

    const userType = locals.session?.user?.userType;
    if (userType !== 'site_admin' && userType !== 'developer') {
      return fail(403, { message: m.unauthorized() });
    }

    try {
      await Promise.all(UGC_LOCALES.map((lang) => invalidateUgcTranslation(hash, lang)));
    } catch (err) {
      console.error('[admin:ugc-hash] invalidateAll failed:', err);
      return fail(500, { message: m.internal_server_error() });
    }
    return { success: true };
  }
};
