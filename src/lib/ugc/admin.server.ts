import mongo from '$lib/db/index.server';
import { ObjectId } from 'mongodb';
import { resolve } from '$app/paths';
import { ENTRIES_COLLECTION } from './entries.server';
import { TRANSLATIONS_COLLECTION } from './translate.server';
import { getQueuedUgcTranslationMap } from './jobs.server';
import {
  UGC_LOCALES,
  ugcTypeKind,
  type UgcContentType,
  type UgcEntryAuditStatus,
  type UgcEntryRecord,
  type UgcHashSummary,
  type UgcHashTranslationSummary,
  type UgcLocale,
  type UgcTranslationRecord,
  type UgcTranslationStatusFilter
} from './types';

/**
 * Shared admin-server helpers for the hash-centered UGC manager: deep links
 * for occurrence rows and hash-summary aggregation. Client-safe *types* live
 * in `./types`; this module is server-only.
 */

/**
 * Resolve the deep link for an occurrence, mirroring the notification
 * system's link logic: comments/deletes/attendance link to their container
 * with an anchor where supported, posts to their university/club page, and
 * profile bios to the author's profile page.
 */
export const buildUgcHref = async (
  db: ReturnType<typeof mongo.db>,
  entry: UgcEntryRecord
): Promise<string | null> => {
  switch (ugcTypeKind(entry.type)) {
    case 'shop':
      return resolve('/(main)/shops/[id]', { id: entry.refId });
    case 'delete_request':
      return resolve('/(main)/shops/delete-requests/[id]', { id: entry.refId });
    case 'attendance_report': {
      // refId is the attendance report's own ObjectId; resolve its shop.
      const report = await db
        .collection<{ shopId?: number | null }>('attendance_reports')
        .findOne({ _id: new ObjectId(entry.refId) }, { projection: { shopId: 1 } });
      return report?.shopId ? resolve('/(main)/shops/[id]', { id: String(report.shopId) }) : null;
    }
    case 'organization': {
      const isClub = await db
        .collection('clubs')
        .findOne({ id: entry.refId }, { projection: { _id: 1 } });
      return isClub
        ? resolve('/(main)/clubs/[id]', { id: entry.refId })
        : resolve('/(main)/universities/[id]', { id: entry.refId });
    }
    case 'comment': {
      const comment = await db
        .collection<{ id: string; shopId?: number; postId?: string; shopDeleteRequestId?: string }>(
          'comments'
        )
        .findOne(
          { id: entry.refId },
          { projection: { id: 1, shopId: 1, postId: 1, shopDeleteRequestId: 1 } }
        );
      if (!comment) return null;
      if (comment.shopDeleteRequestId) {
        return `${resolve('/(main)/shops/delete-requests/[id]', { id: comment.shopDeleteRequestId })}?comment=${comment.id}`;
      }
      if (comment.shopId !== undefined && comment.shopId !== null) {
        return `${resolve('/(main)/shops/[id]', { id: String(comment.shopId) })}?comment=${comment.id}`;
      }
      if (comment.postId) {
        const post = await db
          .collection<{ id: string; universityId?: string; clubId?: string }>('posts')
          .findOne({ id: comment.postId }, { projection: { id: 1, universityId: 1, clubId: 1 } });
        if (post?.universityId) {
          return `${resolve('/(main)/universities/[id]/posts/[postId]', { id: post.universityId, postId: post.id })}?comment=${comment.id}`;
        }
        if (post?.clubId) {
          return `${resolve('/(main)/clubs/[id]/posts/[postId]', { id: post.clubId, postId: post.id })}?comment=${comment.id}`;
        }
      }
      return null;
    }
    case 'post': {
      const post = await db
        .collection<{ id: string; universityId?: string; clubId?: string }>('posts')
        .findOne({ id: entry.refId }, { projection: { id: 1, universityId: 1, clubId: 1 } });
      if (post?.universityId) {
        return resolve('/(main)/universities/[id]/posts/[postId]', {
          id: post.universityId,
          postId: post.id
        });
      }
      if (post?.clubId) {
        return resolve('/(main)/clubs/[id]/posts/[postId]', {
          id: post.clubId,
          postId: post.id
        });
      }
      return null;
    }
    case 'user':
      return resolve('/(main)/users/[id]', { id: entry.refId });
    default:
      return null;
  }
};

const STATUS_FIELDS: { status: UgcEntryAuditStatus; field: string }[] = [
  { status: 'pending', field: 'pending' },
  { status: 'queued', field: 'queued' },
  { status: 'pass', field: 'pass' },
  { status: 'review', field: 'review' },
  { status: 'removed', field: 'removed' }
];

const emptyStatusCounts = (): Record<UgcEntryAuditStatus, number> => ({
  pending: 0,
  queued: 0,
  pass: 0,
  review: 0,
  removed: 0
});

/** Group expression accumulating per-status occurrence counts. */
const statusCountAccumulators: Record<string, unknown> = {};
for (const { status, field } of STATUS_FIELDS) {
  statusCountAccumulators[field] = {
    $sum: { $cond: [{ $eq: ['$auditStatus', status] }, 1, 0] }
  };
}

export const HASH_SUMMARY_GROUP: Record<string, unknown> = {
  _id: '$hash',
  occurrences: { $sum: 1 },
  types: { $addToSet: '$type' },
  updatedAt: { $max: '$updatedAt' },
  createdAt: { $min: '$createdAt' },
  text: { $first: '$text' },
  auditReason: { $first: '$auditReason' },
  auditScore: { $first: '$auditScore' },
  auditSource: { $first: '$auditSource' },
  auditModel: { $first: '$auditModel' },
  authorName: { $first: '$authorName' },
  ...statusCountAccumulators
};

const iso = (value: unknown): string | null => {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return new Date(value).toISOString();
  return null;
};

/** Map a raw hash-summary group doc into the UI shape. */
export const normalizeHashSummary = (row: Record<string, unknown>): UgcHashSummary => {
  const statusCounts = emptyStatusCounts();
  for (const { field } of STATUS_FIELDS) {
    const value = row[field];
    statusCounts[field as UgcEntryAuditStatus] = typeof value === 'number' ? value : 0;
  }
  return {
    hash: String(row._id),
    occurrences: typeof row.occurrences === 'number' ? row.occurrences : 0,
    types: (Array.isArray(row.types) ? row.types : []) as UgcContentType[],
    statusCounts,
    updatedAt: iso(row.updatedAt),
    createdAt: iso(row.createdAt),
    text: typeof row.text === 'string' ? row.text : null,
    auditReason: typeof row.auditReason === 'string' ? row.auditReason : null,
    auditScore: typeof row.auditScore === 'number' ? row.auditScore : null,
    auditSource: typeof row.auditSource === 'string' ? row.auditSource : null,
    auditModel: typeof row.auditModel === 'string' && row.auditModel ? row.auditModel : null,
    authorName: typeof row.authorName === 'string' ? row.authorName : null
  };
};

/**
 * Aggregate the summary for a single content hash (used by the details page).
 * Returns null when the hash has no registry rows.
 */
export const loadUgcHashSummary = async (hash: string): Promise<UgcHashSummary | null> => {
  const db = mongo.db();
  const rows = await db
    .collection<UgcEntryRecord>(ENTRIES_COLLECTION)
    .aggregate<Record<string, unknown>>([{ $match: { hash } }, { $group: HASH_SUMMARY_GROUP }], {
      allowDiskUse: true
    })
    .toArray();
  return rows.length > 0 ? normalizeHashSummary(rows[0]) : null;
};

/**
 * Mongo filter clause matching content hashes by their translation coverage.
 * Shared by the admin UGC list loader and the `all: true` batch action path so
 * "select all matching" operates on the exact same set the admin is viewing.
 */
export const ugcAdminTranslationHashFilter = async (
  db: ReturnType<typeof mongo.db>,
  translationStatus: string | undefined,
  queuedMap?: Map<string, UgcLocale[]>
): Promise<Record<string, unknown> | null> => {
  const status = (translationStatus || 'all') as UgcTranslationStatusFilter;
  if (status === 'all') return null;

  if (status === 'queued') {
    const map = queuedMap ?? (await getQueuedUgcTranslationMap());
    return { hash: { $in: [...map.keys()] } };
  }

  const grouped = await db
    .collection<UgcTranslationRecord>(TRANSLATIONS_COLLECTION)
    .aggregate<{ _id: string; langs: UgcLocale[] }>(
      [{ $group: { _id: '$hash', langs: { $addToSet: '$lang' } } }],
      { allowDiskUse: true }
    )
    .toArray();

  if (status === 'untranslated') {
    const anyCached = grouped.map((row) => row._id);
    return anyCached.length > 0 ? { hash: { $nin: anyCached } } : null;
  }

  if (status === 'translated') {
    const fullHashes = grouped
      .filter((row) => row.langs.length >= UGC_LOCALES.length)
      .map((row) => row._id);
    return { hash: { $in: fullHashes } };
  }

  if (status === 'partial') {
    const partialHashes = grouped
      .filter((row) => row.langs.length > 0 && row.langs.length < UGC_LOCALES.length)
      .map((row) => row._id);
    return { hash: { $in: partialHashes } };
  }

  return null;
};

/**
 * Batched translation status lookup for a page of content hashes: one Mongo
 * query + the Redis queue snapshot.
 */
export const loadUgcHashTranslationSummaries = async (
  db: ReturnType<typeof mongo.db>,
  hashes: string[],
  queuedMap?: Map<string, UgcLocale[]>
): Promise<Map<string, UgcHashTranslationSummary>> => {
  const result = new Map<string, UgcHashTranslationSummary>();
  if (hashes.length === 0) return result;

  const [records, queue] = await Promise.all([
    db
      .collection<UgcTranslationRecord>(TRANSLATIONS_COLLECTION)
      .find({ hash: { $in: hashes } }, { projection: { hash: 1, lang: 1, text: 1, sourceLang: 1 } })
      .toArray(),
    queuedMap ? Promise.resolve(queuedMap) : getQueuedUgcTranslationMap()
  ]);

  const ensure = (hash: string): UgcHashTranslationSummary => {
    let summary = result.get(hash);
    if (!summary) {
      summary = { sourceLang: null, locales: {} };
      result.set(hash, summary);
    }
    return summary;
  };

  for (const record of records) {
    const summary = ensure(record.hash);
    if (!summary.sourceLang && record.sourceLang) {
      summary.sourceLang = record.sourceLang;
    }
    summary.locales[record.lang] = record.text ? 'translated' : 'skipped';
  }

  for (const hash of hashes) {
    const queuedTargets = queue.get(hash);
    if (!queuedTargets?.length) continue;
    const summary = ensure(hash);
    for (const target of queuedTargets) {
      if (!summary.locales[target]) {
        summary.locales[target] = 'queued';
      }
    }
  }

  return result;
};
