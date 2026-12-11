import { betterAuth } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import { mongodbAdapter } from 'better-auth/adapters/mongodb';
import { jwt } from 'better-auth/plugins';
import { apiKey } from '@better-auth/api-key';
import { oauthProvider } from '@better-auth/oauth-provider';
import { passkey } from '@better-auth/passkey';
import { genericOAuth } from 'better-auth/plugins/generic-oauth';
import { oneTimeToken } from 'better-auth/plugins';
import { customSession } from 'better-auth/plugins';
import { sveltekitCookies } from 'better-auth/svelte-kit';
import { getRequestEvent } from '$app/server';
import { env } from '$env/dynamic/private';
import { ObjectId } from 'mongodb';
import { generateValidUsername } from '$lib/utils';
import mongo from '$lib/db/index.server';
import { sendVerificationLinkEmail } from './email.server';
import { syncVerifiedSocialLinkFromAccount } from './social-verify.server';
import type { User } from './types';
import { syncUserAvatarToOSSIfNeeded } from '$lib/images/avatar-sync.server';
import { getCachedOAuthProfile } from './profile-cache';
import { registerOAuthProviders, getTrustedOAuthProviders } from './providers';
import { getPasskeyConfig } from './passkey.server';
import { resolveDefaultPasskeyName } from './passkey-names.server';
import { lookupFidoMdsEntry } from '$lib/fido-mds/snapshot.server';
import { OAUTH_SCOPES } from './oauth/scopes';
import { purgeUgcEntities } from '$lib/ugc/entries.server';
import { API_TOKEN_PREFIX } from '$lib/api-tokens';

const lastActiveUpdates = new Map<string, number>();
const LAST_ACTIVE_DEBOUNCE_MS = 60_000;

const runBackgroundTask = (promise: Promise<unknown>) => {
  const guardedPromise = promise.catch((error) => {
    console.error('Better Auth background task failed:', error);
  });

  try {
    const event = getRequestEvent();
    const platform = event.platform as
      | {
          context?: { waitUntil?: (task: Promise<unknown>) => void };
          ctx?: { waitUntil?: (task: Promise<unknown>) => void };
        }
      | undefined;
    const waitUntil = platform?.context?.waitUntil ?? platform?.ctx?.waitUntil;

    if (waitUntil) {
      waitUntil(guardedPromise);
      return;
    }
  } catch {
    // No active SvelteKit request context; fall back to fire-and-forget.
  }

  void guardedPromise;
};

function resolveId(id: string): ObjectId {
  try {
    return new ObjectId(id);
  } catch {
    return id as unknown as ObjectId;
  }
}

function createAuth() {
  const allowedOrigins =
    env.ALLOWED_ORIGINS?.split(',')
      .map((origin) => origin.trim())
      .filter(Boolean) || [];

  const allowedHosts = allowedOrigins
    .map((origin) => {
      try {
        return new URL(origin).host.trim();
      } catch {
        return null;
      }
    })
    .filter((host): host is string => !!host);

  const passkeyConfig = getPasskeyConfig();

  return betterAuth({
    ...(allowedHosts.length > 0
      ? {
          baseURL: {
            allowedHosts,
            fallback: allowedOrigins[0],
            protocol: 'auto'
          }
        }
      : {}),
    basePath: '/api/auth',
    trustedOrigins: ['*'],
    session: {
      freshAge: 0 // Disable fresh-session requirement for listSessions/revokeSessions
    },
    advanced: {
      trustedProxyHeaders: true,
      ipAddress: {
        ipAddressHeaders: ['cf-connecting-ip', 'ali-cdn-real-ip', 'x-forwarded-for']
      },
      backgroundTasks: {
        handler: runBackgroundTask
      }
    },
    rateLimit: {
      customRules: {
        '/sign-in/**': { window: 10, max: 30 }
      }
    },
    database: mongodbAdapter(mongo.db(), {
      usePlural: true
    }),
    account: {
      storeStateStrategy: 'database',
      skipStateCookieCheck: true,
      accountLinking: {
        enabled: true,
        allowDifferentEmails: true,
        trustedProviders: getTrustedOAuthProviders()
      }
    },
    user: {
      changeEmail: {
        enabled: true,
        updateEmailWithoutVerification: true
      },
      additionalFields: {
        displayName: { type: 'string', required: false },
        userType: { type: 'string', required: false },
        bio: { type: 'string', required: false },
        joinedAt: { type: 'date', required: false, input: false },
        lastActiveAt: { type: 'date', required: false, input: false },
        frequentingArcades: { type: 'json', required: false, input: false },
        starredArcades: { type: 'json', required: false, input: false },
        autoDiscovery: { type: 'json', required: false, input: false },
        isEmailPublic: { type: 'boolean', required: false },
        isActivityPublic: { type: 'boolean', required: false },
        isFootprintPublic: { type: 'boolean', required: false },
        isUniversityPublic: { type: 'boolean', required: false },
        isFrequentingArcadePublic: { type: 'boolean', required: false },
        isStarredArcadePublic: { type: 'boolean', required: false },
        notificationTypes: { type: 'json', required: false, input: false },
        locale: { type: 'string', required: false, input: false },
        autoTranslation: { type: 'json', required: false, input: false },
        fcmTokens: { type: 'json', required: false, input: false },
        fcmTokenUpdatedAt: { type: 'date', required: false, input: false },
        socialLinks: { type: 'json', required: false, input: false },
        phone: { type: 'string', required: false, input: false },
        phoneDialCode: { type: 'string', required: false, input: false }
      },
      deleteUser: {
        enabled: true,
        beforeDelete: async (user) => {
          const db = mongo.db();
          const universityMembersCollection = db.collection('university_members');
          const clubMembersCollection = db.collection('club_members');
          const joinRequestsCollection = db.collection('join_requests');

          // Delete university memberships
          await universityMembersCollection.deleteMany({ userId: user.id });

          // Delete club memberships
          await clubMembersCollection.deleteMany({ userId: user.id });

          // Delete join requests
          await joinRequestsCollection.deleteMany({ userId: user.id });

          // Delete passkeys
          await db.collection('passkeys').deleteMany({
            userId: { $in: [user.id, resolveId(user.id)] }
          });

          await purgeUgcEntities('user', [user.id]);
        }
      }
    },
    emailVerification: {
      expiresIn: 60 * 60 * 24,
      sendVerificationEmail: async ({ user, url }, request) => {
        await sendVerificationLinkEmail({ user, url, request });
      }
    },
    hooks: {
      after: createAuthMiddleware(async (ctx) => {
        const userId = ctx.context.newSession?.user.id;
        if (!userId) {
          return;
        }

        ctx.context.runInBackground(syncUserAvatarToOSSIfNeeded(mongo.db(), userId));
      })
    },
    plugins: [
      genericOAuth({
        config: registerOAuthProviders()
      }),
      passkey({
        rpID: passkeyConfig.rpID,
        rpName: passkeyConfig.rpName,
        ...(passkeyConfig.origins.length > 0 ? { origin: passkeyConfig.origins } : {}),
        registration: {
          afterVerification: async ({ ctx, verification, user, clientData }) => {
            const customName =
              typeof (ctx.body as { name?: unknown } | undefined)?.name === 'string'
                ? (ctx.body as { name: string }).name.trim()
                : '';
            if (customName) {
              return;
            }

            const aaguid = verification.registrationInfo?.aaguid;
            const [existing, mdsEntry] = await Promise.all([
              ctx.context.adapter.findMany<{ name?: string | null }>({
                model: 'passkey',
                where: [{ field: 'userId', value: user.id }]
              }),
              lookupFidoMdsEntry(mongo, aaguid)
            ]);

            const name = resolveDefaultPasskeyName({
              aaguid,
              mdsName: mdsEntry?.name,
              transports: clientData.response.transports,
              userAgent: ctx.headers?.get('user-agent'),
              existingNames: existing
                .map((entry) => entry.name)
                .filter(
                  (value): value is string => typeof value === 'string' && value.trim().length > 0
                )
            });

            return { name };
          }
        }
      }),
      oneTimeToken({
        expiresIn: 2,
        storeToken: 'hashed'
      }),
      jwt(),
      oauthProvider({
        loginPage: '/oauth/sign-in',
        consentPage: '/oauth/consent',
        // `validAudiences` is intentionally left unset: for a dynamic baseURL
        // (allowedHosts) better-auth defaults it to the single per-request base
        // URL, which rejects any other requested resource. This removes
        // cross-audience selection (advisory in @better-auth/oauth-provider
        // before 1.7.0). Resource servers additionally enforce a single
        // audience in verify.server.ts.
        scopes: [...OAUTH_SCOPES],
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        allowPublicClientPrelogin: true,
        clientPrivileges: async ({ action, user }) => {
          if (action === 'read') {
            return true;
          }

          return user?.userType === 'site_admin' || user?.userType === 'developer';
        },
        schema: {
          oauthClient: { modelName: 'oauth_client' },
          oauthConsent: { modelName: 'oauth_consent' },
          oauthAccessToken: { modelName: 'oauth_access_token' },
          oauthRefreshToken: { modelName: 'oauth_refresh_token' }
        },
        // Pinned explicitly, even though it is the plugin default (1.6.30,
        // `dist/index.mjs:2799`). `verify.server.ts` re-implements this exact
        // transform by hand — SHA-256, base64url, unpadded — because the
        // plugin does not export `getStoredToken`. Setting the option here
        // makes the coupling explicit: if anyone ever changes it, that lookup
        // silently stops matching and every OAuth request 401s.
        storeTokens: 'hashed'
      }),
      apiKey({
        defaultPrefix: API_TOKEN_PREFIX,
        defaultKeyLength: 42,
        enableMetadata: true,
        maximumNameLength: 50,
        requireName: true,
        rateLimit: {
          enabled: false
        }
      }),
      customSession(async ({ user, session }) => {
        const userId = user.id;

        const now = Date.now();
        const lastUpdate = lastActiveUpdates.get(userId) ?? 0;
        if (now - lastUpdate > LAST_ACTIVE_DEBOUNCE_MS) {
          lastActiveUpdates.set(userId, now);
          const db = mongo.db();
          await db
            .collection('users')
            .updateOne({ _id: resolveId(userId) }, { $set: { lastActiveAt: new Date() } });
        }

        return {
          user,
          session
        };
      }),
      sveltekitCookies(getRequestEvent)
    ],
    databaseHooks: {
      account: {
        create: {
          after: async (account) => {
            const profile = await getCachedOAuthProfile(account.providerId, account.accountId);

            if (profile) {
              const db = mongo.db();
              const currentUser = await db
                .collection('users')
                .findOne({ _id: resolveId(account.userId) });
              if (!currentUser) return;

              const updates: Record<string, unknown> = {};
              const hasPlaceholderEmail =
                !currentUser.email || currentUser.email.endsWith('.nearcade');
              const hasRealNewEmail = profile.email && !profile.email.endsWith('.nearcade');
              if (hasPlaceholderEmail && hasRealNewEmail) {
                updates.email = profile.email;
                updates.emailVerified = true;
              }
              if (!currentUser.image && profile.image) {
                updates.image = profile.image;
              }

              if (Object.keys(updates).length > 0) {
                await db
                  .collection('users')
                  .updateOne({ _id: resolveId(account.userId) }, { $set: updates });
              }
            }

            // Keep the verified social link in sync with the account binding so
            // binding one side always produces the other (github/discord only).
            // The canonical username comes straight from the cached OAuth
            // profile when present, avoiding an extra provider API call.
            // The provider-side account id is kept on the link so profile
            // URLs can be built without relying on mutable usernames.
            await syncVerifiedSocialLinkFromAccount(
              account.userId,
              account.providerId,
              account.accessToken as string | undefined,
              profile?.username,
              account.accountId ? String(account.accountId) : undefined
            );
          }
        }
      },
      user: {
        create: {
          after: async (user) => {
            const db = mongo.db();
            const usersCollection = db.collection<User>('users');

            const name = user.name ?? null;
            let username: string;
            if (name && /^[A-Za-z0-9_-]+$/.test(name)) {
              const existingUser = await usersCollection.findOne({
                name,
                _id: { $ne: resolveId(user.id) }
              });
              if (!existingUser) {
                username = name;
              } else {
                username = await generateValidUsername(name, user.id, usersCollection);
              }
            } else {
              username = await generateValidUsername(name, user.id, usersCollection);
            }

            await usersCollection.updateOne(
              { _id: resolveId(user.id) },
              {
                $set: {
                  id: user.id,
                  name: username,
                  displayName: user.name,
                  joinedAt: new Date(),
                  lastActiveAt: new Date(),
                  isEmailPublic: false,
                  isActivityPublic: true,
                  isFootprintPublic: false,
                  isUniversityPublic: true,
                  isFrequentingArcadePublic: true,
                  isStarredArcadePublic: true
                }
              }
            );

            // Register the generated handle / display name / sign-up bio as
            // UGC (same path as profile edits). The bio can already be set by
            // the OAuth profile (e.g. phira) before any settings save, so it
            // must be registered here too or it stays unaudited until the
            // next backfill. Lazy import avoids a module cycle with the UGC
            // pipeline.
            try {
              const [{ submitUgc }, { auditUgc }] = await Promise.all([
                import('$lib/ugc/entries.server'),
                import('$lib/ugc/audit.server')
              ]);
              const profileUgc = {
                name: username,
                displayName: user.name ?? '',
                bio: typeof user.bio === 'string' ? user.bio : ''
              };
              submitUgc(
                'user',
                user.id,
                { id: user.id, name: username, displayName: user.name },
                profileUgc
              );
              void auditUgc('user', user.id, profileUgc).catch((err: unknown) =>
                console.error('Failed to audit new user profile UGC:', err)
              );
            } catch (err) {
              console.error('Failed to register new user profile UGC:', err);
            }
          }
        }
      }
    }
  });
}

type Auth = ReturnType<typeof createAuth>;

let _auth: Auth | undefined;

function getAuth(): Auth {
  if (!_auth) {
    _auth = createAuth();
  }

  return _auth;
}

export const auth = new Proxy({} as Auth, {
  get(_target, property) {
    const instance = getAuth();
    const value = Reflect.get(instance, property, instance);

    return typeof value === 'function' ? value.bind(instance) : value;
  }
});
