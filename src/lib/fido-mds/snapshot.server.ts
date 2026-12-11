/**
 * ── FIDO C-MDS Snapshot Server Utilities ───────────────────────────────────
 * Loads persisted `fido_mds` entries from MongoDB into a module-level
 * in-memory map (mirroring `src/lib/openmetro/snapshot.server.ts`), rebuilt
 * lazily when `metadata.lastSyncedAt` advances — re-checked at most once per
 * minute.
 *
 * **Import safety**: keep this module free of SvelteKit-only imports
 * (`$lib/db/index.server`, `$env/*`) so scripts can pass `MongoClient`
 * explicitly.
 */
import type { MongoClient } from 'mongodb';
import fallbackAaguids from './fallback-aaguids.json';
import {
  ANONYMOUS_AAGUID,
  FIDO_MDS_COLLECTION,
  FIDO_MDS_METADATA_ID,
  FIDO_MDS_SCHEMA_VERSION,
  type FidoMdsDoc,
  type FidoMdsEntryDoc,
  type FidoMdsMetadataDoc
} from './schemas';

export interface FidoMdsEntry {
  aaguid: string;
  name: string;
  iconLight: string | null;
  iconDark: string | null;
}

export interface FidoMdsSnapshot {
  versionMs: number;
  serial: number | null;
  entriesByAaguid: Map<string, FidoMdsEntry>;
}

const VERSION_RECHECK_INTERVAL_MS = 60 * 1000;

let snapshot: FidoMdsSnapshot | null = null;
let building: Promise<FidoMdsSnapshot> | null = null;
let lastVersionCheckMs = 0;

/** Drop the in-memory snapshot so the next lookup rebuilds from MongoDB. */
export const invalidateFidoMdsSnapshot = (): void => {
  snapshot = null;
  lastVersionCheckMs = 0;
};

const readSnapshotVersionMs = async (client: MongoClient): Promise<number> => {
  const metadata = await client
    .db()
    .collection<FidoMdsDoc>(FIDO_MDS_COLLECTION)
    .findOne({ _id: FIDO_MDS_METADATA_ID }, { projection: { lastSyncedAt: 1, schemaVersion: 1 } });

  if (
    !metadata ||
    metadata._id !== FIDO_MDS_METADATA_ID ||
    (metadata as FidoMdsMetadataDoc).schemaVersion !== FIDO_MDS_SCHEMA_VERSION
  ) {
    return 0;
  }

  return (metadata as FidoMdsMetadataDoc).lastSyncedAt?.getTime() ?? 0;
};

const buildSnapshot = async (client: MongoClient): Promise<FidoMdsSnapshot> => {
  const collection = client.db().collection<FidoMdsDoc>(FIDO_MDS_COLLECTION);
  const [metadataDoc, entryDocs] = await Promise.all([
    collection.findOne({ _id: FIDO_MDS_METADATA_ID }),
    collection.find({ _id: { $ne: FIDO_MDS_METADATA_ID } }).toArray()
  ]);

  const metadata =
    metadataDoc && metadataDoc._id === FIDO_MDS_METADATA_ID
      ? (metadataDoc as FidoMdsMetadataDoc)
      : null;

  const entriesByAaguid = new Map<string, FidoMdsEntry>();
  for (const doc of entryDocs) {
    if (doc._id === FIDO_MDS_METADATA_ID) continue;
    const entry = doc as FidoMdsEntryDoc;
    const aaguid = entry._id.trim().toLowerCase();
    if (!aaguid || aaguid === ANONYMOUS_AAGUID) continue;
    entriesByAaguid.set(aaguid, {
      aaguid,
      name: entry.name,
      iconLight: entry.iconLight ?? null,
      iconDark: entry.iconDark ?? null
    });
  }

  return {
    versionMs:
      metadata?.schemaVersion === FIDO_MDS_SCHEMA_VERSION
        ? (metadata.lastSyncedAt?.getTime() ?? 0)
        : 0,
    serial: metadata?.serial ?? null,
    entriesByAaguid
  };
};

export const initFidoMdsSnapshot = async (client: MongoClient): Promise<FidoMdsSnapshot> => {
  if (snapshot) return snapshot;
  building ??= buildSnapshot(client)
    .then((built) => {
      snapshot = built;
      lastVersionCheckMs = Date.now();
      return built;
    })
    .finally(() => {
      building = null;
    });
  return building;
};

export const getFidoMdsSnapshot = async (client: MongoClient): Promise<FidoMdsSnapshot> => {
  if (snapshot && Date.now() - lastVersionCheckMs >= VERSION_RECHECK_INTERVAL_MS) {
    const versionMs = await readSnapshotVersionMs(client);
    lastVersionCheckMs = Date.now();
    if (versionMs > snapshot.versionMs) {
      snapshot = null;
    }
  }
  return initFidoMdsSnapshot(client);
};

export const normalizeAaguid = (aaguid?: string | null): string | null => {
  const normalized = aaguid?.trim().toLowerCase();
  if (!normalized || normalized === ANONYMOUS_AAGUID) {
    return null;
  }
  return normalized;
};

type FallbackAaguidRecord = {
  name: string;
  iconLight?: string;
  iconDark?: string;
};

const FALLBACK_AAGUID_MAP = fallbackAaguids as Record<string, FallbackAaguidRecord>;

/**
 * Step 2 lookup from the final community snapshot (`passkeydeveloper/passkey-authenticator-aaguids`)
 * per FIDO RP-Fallback guidance while software passkey providers migrate into FIDO C-MDS.
 */
export const lookupFallbackAaguidEntry = (aaguid?: string | null): FidoMdsEntry | undefined => {
  const normalized = normalizeAaguid(aaguid);
  if (!normalized) {
    return undefined;
  }

  const entry = FALLBACK_AAGUID_MAP[normalized];
  if (!entry) {
    return undefined;
  }

  const iconLight = entry.iconLight ?? null;
  const iconDark = entry.iconDark ?? iconLight;

  return {
    aaguid: normalized,
    name: entry.name,
    iconLight,
    iconDark
  };
};

/** Best-effort lookup: FIDO C-MDS snapshot first, then final local community snapshot fallback. */
export const lookupFidoMdsEntry = async (
  client: MongoClient,
  aaguid?: string | null
): Promise<FidoMdsEntry | undefined> => {
  const normalized = normalizeAaguid(aaguid);
  if (!normalized) {
    return undefined;
  }

  try {
    const snap = await getFidoMdsSnapshot(client);
    const mdsEntry = snap.entriesByAaguid.get(normalized);
    if (mdsEntry) {
      return mdsEntry;
    }
  } catch (err) {
    console.warn('[FIDO MDS Snapshot] Failed to look up AAGUID:', err);
  }

  return lookupFallbackAaguidEntry(normalized);
};
