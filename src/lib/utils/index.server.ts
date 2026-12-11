import { env } from '$env/dynamic/public';
import { env as privateEnv } from '$env/dynamic/private';
import type { User } from '$lib/auth/types';
import mongo from '$lib/db/index.server';
import redis, { ensureConnected } from '$lib/db/redis.server';
import { m } from '$lib/paraglide/messages';
import type { Shop } from '$lib/types';
import { error } from 'console';
import { MongoClient, ObjectId, type Db } from 'mongodb';
import { hasBoundPhone } from '.';

/**
 * Official nearcade account that acts as the author of SYSTEM notifications
 * (e.g. content-removal notices). Loaded once at app init from the runtime
 * env var NEARCADE_OFFICIAL_USER_ID (see `initDatabase`), then cached here
 * for the lifetime of the process.
 */
export interface OfficialUserSnapshot {
  /** Value of NEARCADE_OFFICIAL_USER_ID (user `_id`/`id` hex). */
  userId: string;
  name: string | null;
  displayName?: string | null;
  image: string | null;
}

let officialUser: OfficialUserSnapshot | null = null;

/** Official account snapshot (null until `initDatabase` has run). */
export const getOfficialUser = (): OfficialUserSnapshot | null => officialUser;

export const getOrigin = (request: Request) => {
  // Determine the origin for the bind URL
  let origin: string | undefined = env.PUBLIC_ORIGIN;
  if (!origin) {
    // Fall back to the Host header
    const hostHeader = request.headers.get('host');
    if (hostHeader) {
      // Determine protocol from X-Forwarded-Proto header (set by reverse proxies)
      // Default to https in production, http only for localhost development
      const forwardedProto = request.headers.get('x-forwarded-proto');
      const isSecure =
        forwardedProto === 'https' || (!forwardedProto && !hostHeader.startsWith('localhost:'));
      origin = `${isSecure ? 'https' : 'http'}://${hostHeader}`;
    }
  }
  return origin;
};

export const getCallbackURI = (baseURL: string | undefined, provider: string) =>
  `${(baseURL ?? '').replace(/\/$/, '')}/oauth2/callback/${provider}`;

export const resolveRedirectURI = (
  callbackURI: string | undefined,
  template: string | undefined
) => {
  if (!callbackURI) {
    throw new Error('Missing callback URI');
  }
  const proxyTemplate = (template ?? '').trim();
  if (!proxyTemplate) {
    return callbackURI;
  }

  const callbackUrl = new URL(callbackURI);
  const replacements: Array<[string, string]> = [
    ['{CALLBACK_URI_ENCODED}', encodeURIComponent(callbackURI)],
    ['{CALLBACK_URI}', callbackURI],
    ['{PUBLIC_ORIGIN}', callbackUrl.origin],
    ['{PUBLIC_HOST}', callbackUrl.host]
  ];

  let resolved = proxyTemplate;
  for (const [token, value] of replacements) {
    resolved = resolved.replaceAll(token, value);
  }

  return resolved;
};

/** Group key expression for the indexed fields, e.g. `{ userId: '$userId' }`. */
const groupByFields = (keys: Record<string, 1>) =>
  Object.fromEntries(Object.keys(keys).map((field) => [field, `$${field}`]));

/**
 * Ensure the membership index enforces one row per (user, organization).
 *
 * MongoDB refuses `createIndex` when an index with the same name but different
 * options exists, so an environment that still carries the old non-unique
 * membership index would fail the whole boot on `initDatabase`. The uniqueness
 * rule is the invariant; the leftover index is not — replace it instead.
 */
const ensureUniqueMembershipIndex = async (
  db: Db,
  collectionName: string,
  keys: Record<string, 1>,
  name: string
) => {
  const collection = db.collection(collectionName);
  const existing = (await collection.indexes()).find((index) => index.name === name);

  if (existing?.unique === true) {
    return;
  }

  if (existing) {
    const existingPattern = Object.entries(existing.key);
    const wantedPattern = Object.entries(keys);
    const samePattern =
      existingPattern.length === wantedPattern.length &&
      existingPattern.every(
        ([field, direction], position) =>
          field === wantedPattern[position][0] && Number(direction) === wantedPattern[position][1]
      );

    if (!samePattern) {
      throw new Error(
        `${collectionName}.${name} has a different key pattern than this build expects`
      );
    }
  }

  // Duplicate rows would make the unique index impossible to build. Say so
  // plainly instead of letting a raw E11000 escape from the boot.
  const duplicates = await collection
    .aggregate([
      { $group: { _id: groupByFields(keys), count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $limit: 1 }
    ])
    .toArray();

  if (duplicates.length > 0) {
    throw new Error(
      `${collectionName} holds duplicate (user, organization) rows; merge them before ${name} can be unique`
    );
  }

  if (existing) {
    // Converting in place keeps the collection indexed throughout. MongoDB 8.0
    // validates and prepares the index in a first command and finalizes it in
    // a second; older servers convert in a single command.
    try {
      await db.command({ collMod: collectionName, index: { name, prepareUnique: true } });
      await db.command({ collMod: collectionName, index: { name, unique: true } });
      return;
    } catch {
      try {
        await db.command({ collMod: collectionName, index: { name, unique: true } });
        return;
      } catch {
        // The server cannot convert the index, so it is rebuilt below.
      }
    }

    await collection.dropIndex(name);
  }

  try {
    await collection.createIndex(keys, { name, unique: true });
  } catch (error) {
    // Never leave the collection without its index, not even when the unique
    // build is what failed.
    await collection.createIndex(keys, { name }).catch(() => {});
    throw error;
  }
};

export const initDatabase = async (mongo: MongoClient) => {
  const db = mongo.db();

  await Promise.all([
    // users
    db.collection('users').createIndex({ id: 1 }, { name: 'id_1', unique: true }),

    // shops
    db.collection('shops').createIndex({ id: 1 }, { name: 'id_1', unique: true }),
    db.collection('shops').createIndex({ location: '2dsphere' }, { name: 'location_2dsphere' }),
    // transit.metro.stationId — serves the discover metro arm ($in over
    // reachable stations), metro-station rankings, and station-centric
    // lookups; only shops with a persisted openmetro assignment participate.
    db.collection('shops').createIndex(
      { 'transit.metro.stationId': 1 },
      {
        name: 'transit_metro_stationId_1',
        partialFilterExpression: { 'transit.metro.stationId': { $exists: true } }
      }
    ),
    // stats.currentAttendanceExpiresAt — serves the attendance-stats
    // reconciler's "caches past their expiry marker" query; only shops with a
    // live attendance cache participate.
    db.collection('shops').createIndex(
      { 'stats.currentAttendanceExpiresAt': 1 },
      {
        name: 'stats_currentAttendanceExpiresAt_1',
        partialFilterExpression: { 'stats.currentAttendanceExpiresAt': { $exists: true } }
      }
    ),

    // machines
    db.collection('machines').createIndex({ id: 1 }, { name: 'id_1', unique: true }),
    // unique only among machines that have one — never-activated machines
    // carry no field
    db.collection('machines').createIndex(
      { apiSecretHash: 1 },
      {
        name: 'apiSecretHash_1',
        unique: true,
        partialFilterExpression: { apiSecretHash: { $exists: true } }
      }
    ),

    // queues
    db
      .collection('queues')
      .createIndex({ updatedAt: 1 }, { name: 'updatedAt_ttl', expireAfterSeconds: 86400 }),

    // accounts
    db
      .collection('accounts')
      .createIndex({ userId: 1, providerId: 1 }, { name: 'userId_1_providerId_1' }),

    // passkeys
    db.collection('passkeys').createIndex({ userId: 1 }, { name: 'userId_1' }),
    db
      .collection('passkeys')
      .createIndex({ credentialID: 1 }, { name: 'credentialID_1', unique: true }),

    // notifications
    db
      .collection('notifications')
      .createIndex({ targetUserId: 1, readAt: 1 }, { name: 'targetUserId_1_readAt_1' }),

    // club_members — one membership row per (user, club).
    ensureUniqueMembershipIndex(db, 'club_members', { userId: 1, clubId: 1 }, 'userId_1_clubId_1'),

    // university_members — one membership row per (user, university).
    ensureUniqueMembershipIndex(
      db,
      'university_members',
      { userId: 1, universityId: 1 },
      'userId_1_universityId_1'
    ),

    // invite_links — every lookup and the atomic use-claim filter on `code`.
    db.collection('invite_links').createIndex({ code: 1 }, { name: 'code_1', unique: true }),

    // posts
    db.collection('posts').createIndex({ id: 1 }, { name: 'id_1', unique: true }),
    // User profile feed + heatmap: per-author recency reads and day-range counts.
    db
      .collection('posts')
      .createIndex({ createdBy: 1, createdAt: -1 }, { name: 'createdBy_1_createdAt_-1' }),

    // announcements
    db.collection('announcements').createIndex({ id: 1 }, { name: 'id_1', unique: true }),
    db
      .collection('announcements')
      .createIndex(
        { status: 1, publishedAt: -1, expiresAt: 1, isPinned: -1 },
        { name: 'status_1_publishedAt_-1_expiresAt_1_isPinned_-1' }
      ),

    // announcement read cursors
    db
      .collection('announcement_read_state')
      .createIndex({ userId: 1 }, { name: 'userId_1', unique: true }),

    // comments
    db.collection('comments').createIndex({ id: 1 }, { name: 'id_1', unique: true }),
    // Profile feed + heatmap reads filter comments by author and timestamp;
    // shopId/shopDeleteRequestId variants serve the shop-comment and
    // delete-request-comment activity pipelines.
    db
      .collection('comments')
      .createIndex({ createdBy: 1, createdAt: -1 }, { name: 'createdBy_1_createdAt_-1' }),
    db
      .collection('comments')
      .createIndex(
        { createdBy: 1, shopId: 1, createdAt: -1 },
        { name: 'createdBy_1_shopId_1_createdAt_-1' }
      ),
    db
      .collection('comments')
      .createIndex(
        { createdBy: 1, shopDeleteRequestId: 1, createdAt: -1 },
        { name: 'createdBy_1_shopDeleteRequestId_1_createdAt_-1' }
      ),

    // post_votes / comment_votes / shop_delete_request_votes — same feed +
    // per-user day-count pattern as above.
    db
      .collection('post_votes')
      .createIndex({ userId: 1, createdAt: -1 }, { name: 'userId_1_createdAt_-1' }),
    db
      .collection('comment_votes')
      .createIndex({ userId: 1, createdAt: -1 }, { name: 'userId_1_createdAt_-1' }),
    db
      .collection('shop_delete_request_votes')
      .createIndex({ userId: 1, createdAt: -1 }, { name: 'userId_1_createdAt_-1' }),

    // attendances — check-in history (footprint-gated) reads by user + time.
    db
      .collection('attendances')
      .createIndex({ userId: 1, attendedAt: -1 }, { name: 'userId_1_attendedAt_-1' }),

    // attendance_reports — per-reporter recency reads + footprint-gated day counts.
    db
      .collection('attendance_reports')
      .createIndex({ reportedBy: 1, reportedAt: -1 }, { name: 'reportedBy_1_reportedAt_-1' }),

    // clubs — club-creation activities read by creator + time.
    db
      .collection('clubs')
      .createIndex({ createdBy: 1, createdAt: -1 }, { name: 'createdBy_1_createdAt_-1' }),

    // clubs
    db.collection('clubs').createIndex({ id: 1 }, { name: 'id_1', unique: true }),
    db.collection('clubs').createIndex({ slug: 1 }, { name: 'slug_1' }),

    // images
    db.collection('images').createIndex({ id: 1 }, { name: 'id_1', unique: true }),

    // universities
    db.collection('universities').createIndex({ id: 1 }, { name: 'id_1', unique: true }),
    db
      .collection('universities')
      .createIndex(
        { _id: 1, 'campuses.latitude': 1, 'campuses.longitude': 1 },
        { name: 'campus_index', unique: true }
      ),

    // regions
    db.collection('regions').createIndex({ id: 1 }, { name: 'id_1' }),
    db.collection('regions').createIndex({ level: 1 }, { name: 'level_1' }),
    db.collection('regions').createIndex({ parentId: 1 }, { name: 'parentId_1' }),

    // ugc_translations — content-addressed (`${hash}:${lang}` primary key);
    // createdAt only feeds admin dashboards, lookups go through _id.
    db.collection('ugc_translations').createIndex({ createdAt: 1 }, { name: 'createdAt_1' }),

    // ugc_audits — verdict cache keyed by content hash (`_id`); no secondary
    // indexes needed — every lookup is by hash.

    // ugc_entries — occurrence ledger (`${type}:${refId}[:${key}]` primary
    // key). Content-addressing queries go through `hash`; the admin manager
    // filters by audit status + precise content type sorted by recency;
    // registration groups by entity family.
    db.collection('ugc_entries').createIndex({ hash: 1 }, { name: 'hash_1' }),
    db.collection('ugc_entries').createIndex({ type: 1, refId: 1 }, { name: 'type_1_refId_1' }),
    db
      .collection('ugc_entries')
      .createIndex(
        { auditStatus: 1, type: 1, updatedAt: -1 },
        { name: 'auditStatus_1_type_1_updatedAt_-1' }
      ),

    // admin_stats_snapshots — dashboard stock history (one doc per scope+day).
    db
      .collection('admin_stats_snapshots')
      .createIndex({ scope: 1, date: -1 }, { name: 'scope_1_date_-1', unique: true }),

    // shop_changelog — append-only audit ledger, never rewritten. Every read is
    // "newest first, narrowed by some dimension", so each filter dimension gets
    // a matching createdAt-suffixed index: the trailing -1 lets the sort ride
    // the same index instead of an in-memory blocking sort.
    //
    // Free-text search stays a substring scan by design (users expect
    // mid-token matches, which a text index cannot serve). Because the scan can
    // walk createdAt in reverse and stop as soon as `skip + limit` rows have been
    // found, sparse-result queries stay bounded in the common case.
    db.collection('shop_changelog').createIndex({ createdAt: -1 }, { name: 'createdAt_-1' }),
    db
      .collection('shop_changelog')
      .createIndex({ shopId: 1, createdAt: -1 }, { name: 'shopId_1_createdAt_-1' }),
    db
      .collection('shop_changelog')
      .createIndex({ action: 1, createdAt: -1 }, { name: 'action_1_createdAt_-1' }),
    db
      .collection('shop_changelog')
      .createIndex(
        { 'fieldInfo.field': 1, createdAt: -1 },
        { name: 'fieldInfo_field_1_createdAt_-1' }
      ),
    db
      .collection('shop_changelog')
      .createIndex({ userId: 1, createdAt: -1 }, { name: 'userId_1_createdAt_-1' }),

    // shop_changelog_snapshots — private reversal snapshots for rollback
    // changelog entries. The public ledger must never carry full shop
    // documents (its metadata is readable by anyone), so applyShopRollback
    // stores the pre-rollback shop verbatim here, keyed by the rollback
    // entry's id; only the reversal path in changelog.server.ts reads it.
    // shopId + createdAt serves future cleanup and admin inspection.
    db
      .collection('shop_changelog_snapshots')
      .createIndex({ entryId: 1 }, { name: 'entryId_1', unique: true }),
    db
      .collection('shop_changelog_snapshots')
      .createIndex({ shopId: 1, createdAt: -1 }, { name: 'shopId_1_createdAt_-1' }),

    // deleted_shops — write-once archive of removed shops; each record keeps the
    // shop snapshot plus deletedAt/deletedBy/deleteRequestId. The admin browser
    // only ever reads "newest deletion first, narrowed by some dimension", so
    // each filter dimension gets a deletedAt-suffixed index and the trailing -1
    // lets the sort ride the same index.
    //
    // Free-text search is a substring scan over the archived name/address by
    // design (mid-token matches, which a text index cannot serve); as on
    // shop_changelog it can walk deletedAt in reverse and stop once
    // `skip + limit` rows are found.
    db.collection('deleted_shops').createIndex({ deletedAt: -1 }, { name: 'deletedAt_-1' }),
    db.collection('deleted_shops').createIndex({ id: 1 }, { name: 'id_1' }),
    db
      .collection('deleted_shops')
      .createIndex({ deletedBy: 1, deletedAt: -1 }, { name: 'deletedBy_1_deletedAt_-1' }),
    db
      .collection('deleted_shops')
      .createIndex({ deleteRequestId: 1 }, { name: 'deleteRequestId_1' }),

    // shop_delete_requests — the deleted-shops browser joins each archived shop
    // back to the request that justified it; without this the lookup degrades to
    // a collection scan per row.
    db.collection('shop_delete_requests').createIndex({ id: 1 }, { name: 'id_1' })
  ]);

  // Official nearcade account — the author of SYSTEM notifications. Read
  // once at init (NEARCADE_OFFICIAL_USER_ID) and cached module-side above so
  // removal notices carry the real user's id, display name and avatar.
  const officialUserId = privateEnv.NEARCADE_OFFICIAL_USER_ID?.trim();
  if (officialUserId) {
    try {
      interface OfficialUserDoc {
        name?: unknown;
        displayName?: unknown;
        image?: unknown;
      }
      const projection = { name: 1, displayName: 1, image: 1 };
      let official: OfficialUserDoc | null = null;
      try {
        official = (await db
          .collection('users')
          .findOne(
            { _id: new ObjectId(officialUserId) },
            { projection }
          )) as OfficialUserDoc | null;
      } catch {
        official = null;
      }
      if (!official) {
        official = (await db
          .collection('users')
          .findOne({ id: officialUserId }, { projection })) as OfficialUserDoc | null;
      }
      officialUser = {
        userId: officialUserId,
        name: typeof official?.name === 'string' && official.name ? official.name : null,
        displayName:
          typeof official?.displayName === 'string' && official.displayName
            ? official.displayName
            : null,
        image: typeof official?.image === 'string' && official.image ? official.image : null
      };
    } catch (err) {
      console.error('[init] Failed to load official system actor:', err);
    }
  }
};

export const getCurrentAttendance = async (userId: string) => {
  const attendancePattern = `nearcade:attend:*:${userId}:*`;
  const db = mongo.db();
  const shopsCollection = db.collection<Shop>('shops');

  await ensureConnected();
  const keys = await redis.keys(attendancePattern);

  if (keys.length > 0) {
    const keyParts = keys[0].split(':');
    const id = keyParts[2];
    const attendedAt = new Date(decodeURIComponent(keyParts[4]));
    const visitingShop = await shopsCollection.findOne({
      id: parseInt(id)
    });
    if (visitingShop) {
      return { shop: visitingShop, attendedAt };
    }
  }
  return null;
};

export const requireBoundPhone = (user?: User | null): void => {
  if (user?.userType === 'site_admin') {
    return;
  }
  if (!hasBoundPhone(user)) {
    error(403, m.phone_binding_required());
  }
};

export const sendWeChatTemplateMessage = async (
  userId: string | undefined,
  templateId: string,
  data: Record<string, string>,
  url?: string
) => {
  const db = mongo.db();
  const accountsCollection = db.collection('accounts');
  const userAccount = await accountsCollection.findOne({
    userId: new ObjectId(userId),
    providerId: 'wechat'
  });
  if (userAccount && userAccount.accountId) {
    const openId = userAccount.accountId;

    await ensureConnected();
    const accessToken = await redis.get('nearcade:wechat:access_token');

    if (!accessToken) {
      console.error('WeChat access token not found in Redis');
      return;
    }

    const formattedData: Record<string, { value: string }> = {};
    for (const [key, value] of Object.entries(data)) {
      formattedData[key] = { value };
    }

    const body = {
      touser: openId,
      template_id: templateId,
      url,
      data: formattedData
    };

    console.log(body);

    try {
      const response = await fetch(
        `https://api.weixin.qq.com/cgi-bin/message/template/send?access_token=${accessToken}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(body)
        }
      );
      const result = await response.json();
      console.log('WeChat template message result:', result);
    } catch (error) {
      console.error('Error sending WeChat template message:', error);
    }
  }
};
