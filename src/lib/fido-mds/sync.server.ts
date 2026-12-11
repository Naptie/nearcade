/**
 * ── FIDO C-MDS Sync Core ───────────────────────────────────────────────────
 * Fetches the FIDO Convenience Metadata Service BLOB (`c-mds.fidoalliance.org`),
 * conditionally skips unchanged serials via `localCopySerial` / `If-None-Match`
 * (304 Not Modified), and persists trimmed `{ name, iconLight, iconDark }`
 * entries to MongoDB (`fido_mds`).
 *
 * Script-safe: `MongoClient` is injected and no SvelteKit-only imports are used.
 */
import type { AnyBulkWriteOperation, MongoClient } from 'mongodb';
import {
  ANONYMOUS_AAGUID,
  FIDO_MDS_COLLECTION,
  FIDO_MDS_METADATA_ID,
  FIDO_MDS_SCHEMA_VERSION,
  type FidoMdsDoc,
  type FidoMdsEntryDoc,
  type FidoMdsMetadataDoc
} from './schemas';
import { invalidateFidoMdsSnapshot } from './snapshot.server';

export const DEFAULT_FIDO_MDS_URL = 'https://c-mds.fidoalliance.org/';
const BULK_WRITE_CHUNK_SIZE = 500;
const FETCH_TIMEOUT_MS = 30_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface FidoMdsSyncProgress {
  processed: number;
  total: number | null;
}

export type FidoMdsSyncSummary = Record<string, number | string | boolean | null>;

export interface FidoMdsSyncResult {
  progress: FidoMdsSyncProgress;
  summary: FidoMdsSyncSummary;
}

export interface RunFidoMdsSyncOptions {
  client: MongoClient;
  baseUrl?: string;
  force?: boolean;
  reportProgress?: (
    progress: FidoMdsSyncProgress,
    summary?: FidoMdsSyncSummary | null
  ) => Promise<void>;
}

export interface ParsedFidoMdsEntry {
  aaguid: string;
  name: string;
  iconLight: string | null;
  iconDark: string | null;
}

export interface ParsedFidoMdsPayload {
  serial: number;
  entries: ParsedFidoMdsEntry[];
}

export const sanitizeIconUri = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  const lower = trimmed.toLowerCase();
  if (lower.startsWith('data:image/') || lower.startsWith('https://')) {
    return trimmed;
  }

  return null;
};

const extractFriendlyName = (friendlyNames: unknown): string | null => {
  if (!friendlyNames || typeof friendlyNames !== 'object') {
    return null;
  }

  const map = friendlyNames as Record<string, unknown>;
  if (typeof map['en-US'] === 'string' && map['en-US'].trim()) {
    return map['en-US'].trim();
  }

  for (const val of Object.values(map)) {
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }

  return null;
};

const parseSerial = (payloadNo: unknown, headerEtag?: string | null): number | null => {
  if (typeof payloadNo === 'number' && Number.isInteger(payloadNo) && payloadNo >= 0) {
    return payloadNo;
  }

  if (typeof headerEtag === 'string') {
    const stripped = headerEtag.trim().replace(/^W\//i, '').replaceAll('"', '').trim();
    if (/^\d+$/.test(stripped)) {
      return Number.parseInt(stripped, 10);
    }
  }

  return null;
};

export const parseFidoMdsPayload = (
  payload: unknown,
  headerEtag?: string | null
): ParsedFidoMdsPayload => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('FIDO C-MDS payload is not a JSON object');
  }

  const record = payload as Record<string, unknown>;
  const serial = parseSerial(record.no, headerEtag);
  if (serial === null) {
    throw new Error('FIDO C-MDS payload is missing a valid serial number');
  }

  const entries: ParsedFidoMdsEntry[] = [];
  for (const [rawKey, rawValue] of Object.entries(record)) {
    if (rawKey === 'no') continue;

    const aaguid = rawKey.trim().toLowerCase();
    if (!UUID_PATTERN.test(aaguid) || aaguid === ANONYMOUS_AAGUID) continue;
    if (!rawValue || typeof rawValue !== 'object') continue;

    const entry = rawValue as Record<string, unknown>;
    const name = extractFriendlyName(entry.friendlyNames);
    if (!name) continue;

    const icon = sanitizeIconUri(entry.icon);
    const iconDarkRaw = sanitizeIconUri(entry.iconDark);
    const providerLight = sanitizeIconUri(entry.providerLogoLight);
    const providerDark = sanitizeIconUri(entry.providerLogoDark);

    // Per FIDO RP-Fallback guidance: prefer specific icon/iconDark over providerLogoLight/Dark.
    const iconLight = icon ?? providerLight ?? iconDarkRaw ?? providerDark ?? null;
    const iconDark = iconDarkRaw ?? providerDark ?? icon ?? providerLight ?? null;

    entries.push({
      aaguid,
      name,
      iconLight,
      iconDark
    });
  }

  return { serial, entries };
};

export const runFidoMdsSync = async ({
  client,
  baseUrl = DEFAULT_FIDO_MDS_URL,
  force = false,
  reportProgress
}: RunFidoMdsSyncOptions): Promise<FidoMdsSyncResult> => {
  await reportProgress?.({ processed: 0, total: null });

  const collection = client.db().collection<FidoMdsDoc>(FIDO_MDS_COLLECTION);
  const existingMetaRaw = await collection.findOne({ _id: FIDO_MDS_METADATA_ID });
  const existingMeta =
    existingMetaRaw && existingMetaRaw._id === FIDO_MDS_METADATA_ID
      ? (existingMetaRaw as FidoMdsMetadataDoc)
      : null;

  const canUseConditional =
    !force &&
    existingMeta !== null &&
    existingMeta.schemaVersion === FIDO_MDS_SCHEMA_VERSION &&
    existingMeta.entryCount > 0;

  const requestUrl = new URL(baseUrl);
  const headers: Record<string, string> = {
    Accept: 'application/json'
  };

  if (canUseConditional) {
    requestUrl.searchParams.set('localCopySerial', String(existingMeta.serial));
    headers['If-None-Match'] = `"${existingMeta.serial}"`;
  }

  const response = await fetch(requestUrl.toString(), {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });

  const now = new Date();

  if (response.status === 304 && existingMeta) {
    await collection.updateOne({ _id: FIDO_MDS_METADATA_ID }, { $set: { lastSyncedAt: now } });
    const progress: FidoMdsSyncProgress = {
      processed: existingMeta.entryCount,
      total: existingMeta.entryCount
    };
    const summary: FidoMdsSyncSummary = {
      unchanged: true,
      serial: existingMeta.serial,
      entryCount: existingMeta.entryCount
    };
    await reportProgress?.(progress, summary);
    return { progress, summary };
  }

  if (!response.ok) {
    const bodyText = (await response.text().catch(() => '')).slice(0, 200);
    throw new Error(
      `FIDO C-MDS fetch failed with HTTP ${response.status}${bodyText ? `: ${bodyText}` : ''}`
    );
  }

  const payload = (await response.json()) as unknown;
  const parsed = parseFidoMdsPayload(payload, response.headers.get('etag'));

  if (parsed.entries.length === 0) {
    throw new Error('FIDO C-MDS returned 0 valid authenticator entries; refusing to wipe cache');
  }

  const total = parsed.entries.length;
  await reportProgress?.({ processed: 0, total });

  for (let offset = 0; offset < parsed.entries.length; offset += BULK_WRITE_CHUNK_SIZE) {
    const slice = parsed.entries.slice(offset, offset + BULK_WRITE_CHUNK_SIZE);
    const operations: AnyBulkWriteOperation<FidoMdsDoc>[] = slice.map((entry) => ({
      replaceOne: {
        filter: { _id: entry.aaguid },
        replacement: {
          _id: entry.aaguid,
          name: entry.name,
          iconLight: entry.iconLight,
          iconDark: entry.iconDark,
          updatedAt: now
        } satisfies FidoMdsEntryDoc,
        upsert: true
      }
    }));

    await collection.bulkWrite(operations, { ordered: false });
    await reportProgress?.({ processed: Math.min(offset + slice.length, total), total });
  }

  await collection.deleteMany({
    _id: {
      $ne: FIDO_MDS_METADATA_ID,
      $nin: parsed.entries.map((entry) => entry.aaguid)
    }
  });

  await collection.replaceOne(
    { _id: FIDO_MDS_METADATA_ID },
    {
      _id: FIDO_MDS_METADATA_ID,
      schemaVersion: FIDO_MDS_SCHEMA_VERSION,
      serial: parsed.serial,
      entryCount: parsed.entries.length,
      lastSyncedAt: now
    } satisfies FidoMdsMetadataDoc,
    { upsert: true }
  );

  invalidateFidoMdsSnapshot();

  const progress: FidoMdsSyncProgress = { processed: total, total };
  const summary: FidoMdsSyncSummary = {
    unchanged: false,
    serial: parsed.serial,
    entryCount: parsed.entries.length
  };
  await reportProgress?.(progress, summary);

  return { progress, summary };
};
