export const FIDO_MDS_COLLECTION = 'fido_mds';
export const FIDO_MDS_METADATA_ID = 'metadata';
export const FIDO_MDS_SCHEMA_VERSION = 1;
export const ANONYMOUS_AAGUID = '00000000-0000-0000-0000-000000000000';

export interface FidoMdsMetadataDoc {
  _id: typeof FIDO_MDS_METADATA_ID;
  schemaVersion: number;
  serial: number;
  entryCount: number;
  lastSyncedAt: Date;
}

export interface FidoMdsEntryDoc {
  _id: string;
  name: string;
  iconLight: string | null;
  iconDark: string | null;
  updatedAt: Date;
}

export type FidoMdsDoc = FidoMdsMetadataDoc | FidoMdsEntryDoc;
