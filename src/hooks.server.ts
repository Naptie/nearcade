import { initRegionCache } from '$lib/regions/utils.server';
import { sequence } from '@sveltejs/kit/hooks';
import pc from 'picocolors';
import {
  redirect,
  error,
  isHttpError,
  type RequestEvent,
  type Handle,
  type HandleServerError,
  type ServerInit
} from '@sveltejs/kit';
import { paraglideMiddleware } from '$lib/paraglide/server';
import { locales } from '$lib/paraglide/runtime';
import { createSeoHandler } from '$lib/endpoints/seo.server';
import { handleLocaleQuery } from '$lib/endpoints/locale-query.server';
import { svelteKitHandler } from 'better-auth/svelte-kit';
import { m } from '$lib/paraglide/messages';
import { base } from '$app/paths';
import { getAvailableOSS } from '$lib/oss';
import { decompressLocationData } from '$lib/utils/url';
import { parseLegacyShopParams } from '$lib/utils/shops/id';
import { building, dev } from '$app/environment';
import { auth } from '$lib/auth/index.server';
import {
  EMAIL_SETTINGS_ROUTE,
  POST_LOGIN_EMAIL_PROMPT_QUERY_PARAM,
  requiresEmailBinding,
  stripPostLoginMarker
} from '$lib/auth/email';
import { resolveOAuthAccessTokenSession } from '$lib/auth/oauth/verify.server';
import type { OAuthScope } from '$lib/auth/oauth/scopes';
import { resolveContractScope } from '$lib/api/routes';
import { errorResponse } from '$lib/api/errors';
import { RPC_MOUNT } from '$lib/api/paths';
import { API_TOKEN_PREFIX } from '$lib/api-tokens';
import { SSC_SECRET, CORS_ALLOWED_ORIGINS } from '$env/static/private';
import { setRequestCookie } from '$lib/utils/cookie';
import { lookupIpRegion } from '$lib/endpoints/ip-lookup.server';
import { handleWellKnown } from '$lib/endpoints/well-known.server';
import { getClientIp } from '$lib/utils/ip.server';
import { initDatabase } from '$lib/utils/index.server';
import { applyCachePolicy } from '$lib/http/cache-policy.server';

const reportError: HandleServerError = ({ status, error }) => {
  if (isHttpError(error)) {
    const body = error.body;
    const message = typeof body === 'string' ? body : body?.message;
    return {
      message: message || m.unexpected_error(),
      code: String(status)
    };
  }

  if (status === 404) {
    return { message: '', code: '404' };
  }

  console.error(error);
  return {
    message: m.unexpected_error(),
    code: '500'
  };
};

/**
 * How a request's session is resolved.
 *
 * - `blocked` — an OAuth token that may not call this path at all (403).
 * - `oauth`   — the request carries an OAuth access token. `requiredScopes` is
 *               what the token must hold; `undefined` means "resolve the token
 *               but check no scope here".
 * - `default` — whatever better-auth resolves: a session cookie, an API
 *               token, or nothing at all.
 */
type SessionMode =
  { kind: 'blocked' } | { kind: 'oauth'; requiredScopes?: OAuthScope[] } | { kind: 'default' };

const resolveSessionMode = (event: RequestEvent): SessionMode => {
  const { pathname } = event.url;
  const authHeader = event.request.headers.get('Authorization');

  if (!authHeader?.startsWith('Bearer ')) {
    return { kind: 'default' };
  }

  const token = authHeader.slice(7);
  if (token.startsWith(API_TOKEN_PREFIX) || token === SSC_SECRET) {
    return { kind: 'default' };
  }

  if (!pathname.startsWith(`${base}/api/`) || pathname.startsWith(`${base}/api/auth/`)) {
    return { kind: 'default' };
  }

  // The typed RPC surface carries the procedure in the URL rather than the HTTP
  // method the contract declares, so the REST path table cannot resolve it —
  // and it would return "blocked" for every third-party OAuth caller, because
  // no contract route is mounted under `/api/_rpc`. The router's own scope
  // middleware already checks the scope against the procedure actually being
  // invoked, from the contract metadata, so the hook only has to resolve the
  // token and let that middleware decide.
  if (pathname === `${base}${RPC_MOUNT}` || pathname.startsWith(`${base}${RPC_MOUNT}/`)) {
    return { kind: 'oauth' };
  }

  const apiPath = pathname.startsWith(base) ? pathname.slice(base.length) : pathname;
  const policy = resolveContractScope(apiPath, event.request.method);

  if (policy.kind === 'closed') {
    return { kind: 'blocked' };
  }
  if (policy.kind === 'open') {
    // Reachable by anyone: resolve the token, but demand no scope of it.
    return { kind: 'oauth' };
  }
  return { kind: 'oauth', requiredScopes: [policy.scope] };
};

// Origins allowed to make credentialed cross-origin API requests, configured at
// build time as a comma-separated list (e.g. "https://naptie.github.io").
const CORS_ALLOWED_ORIGIN_SET = new Set(
  CORS_ALLOWED_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
);

// Loopback origins are always allowed for local development.
const LOCAL_DEV_CORS_ORIGIN_PATTERN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

const resolveCorsOrigin = (origin: string | null): string => {
  if (!origin) return '*';
  return CORS_ALLOWED_ORIGIN_SET.has(origin) || LOCAL_DEV_CORS_ORIGIN_PATTERN.test(origin)
    ? origin
    : '*';
};

const handleOptions: Handle = async ({ event, resolve }) => {
  const { pathname } = event.url;

  if (event.request.method === 'OPTIONS' && pathname.startsWith(`${base}/api/`)) {
    const corsOrigin = resolveCorsOrigin(event.request.headers.get('origin'));
    const headers: Record<string, string> = {
      'Access-Control-Allow-Origin': corsOrigin,
      'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
      'Access-Control-Allow-Headers':
        event.request.headers.get('access-control-request-headers') || '*'
    };
    if (corsOrigin !== '*') {
      headers['Access-Control-Allow-Credentials'] = 'true';
      headers['Vary'] = 'Origin';
    }
    return new Response(null, { status: 200, headers });
  }
  return resolve(event);
};

const handleCachePolicy: Handle = async ({ event, resolve }) => {
  const response = await resolve(event);
  return applyCachePolicy(event.request, response);
};

const handleSeo = createSeoHandler(locales);

const handleParaglide: Handle = async ({ event, resolve }) => {
  // Signed-in users get their locale from the database so it stays
  // consistent across devices; the cookie is still written so client-side
  // paraglide runtime calls (getLocale/setLocale paths) agree with it.
  const dbLocale = event.locals.user?.locale;
  if (dbLocale && (locales as readonly string[]).includes(dbLocale)) {
    event.cookies.set('PARAGLIDE_LOCALE', dbLocale, {
      path: '/',
      maxAge: 60 * 60 * 24 * 400, // ~1 year, matching Paraglide default
      sameSite: 'lax',
      httpOnly: false
    });
    event.request = setRequestCookie(event.request, 'PARAGLIDE_LOCALE', dbLocale);
  }

  return paraglideMiddleware(event.request, async ({ request, locale }) => {
    event.request = request;

    const response = await resolve(event, {
      transformPageChunk: ({ html }) => html.replace('%paraglide.lang%', locale)
    });

    response.headers.set('Content-Language', locale);
    return response;
  });
};

const handleHeaders: Handle = async ({ event, resolve }) => {
  const response = await resolve(event);
  const { pathname } = event.url;
  if (pathname.startsWith(`${base}/api/`)) {
    try {
      const corsOrigin = resolveCorsOrigin(event.request.headers.get('origin'));
      response.headers.set('Access-Control-Allow-Origin', corsOrigin);
      response.headers.set('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
      response.headers.set('Access-Control-Allow-Headers', '*');
      if (corsOrigin !== '*') {
        response.headers.set('Access-Control-Allow-Credentials', 'true');
        response.headers.append('Vary', 'Origin');
      }
    } catch {
      // Intentionally ignore errors when setting headers
    }
  }
  return response;
};

const handleDiscoverShortcut: Handle = async ({ event, resolve }) => {
  const { pathname, search } = event.url; // `search` is the raw string, e.g., "?d=..."

  // We check for the root path '/' and a search query starting with '?d='
  if (pathname === '/' && search.startsWith('?d=')) {
    // Get the raw, non-decoded 'd' value
    const d = search.substring(3);
    let targetUrl: string | null = null;

    try {
      // Decompress the data
      const { latitude, longitude, radius, name } = decompressLocationData(d);

      // Build the target URL
      const targetParams = new URLSearchParams();
      targetParams.set('latitude', latitude.toString());
      targetParams.set('longitude', longitude.toString());
      targetParams.set('radius', radius.toString());
      targetParams.set('name', name);

      targetUrl = `/discover?${targetParams.toString()}`;
    } catch (error) {
      console.error('Failed to decompress shortcut URL:', error);
    }

    if (targetUrl) {
      // Redirect to the constructed discover URL
      redirect(308, targetUrl);
    }
  }

  // Otherwise, proceed with normal request handling
  return resolve(event);
};

const handleUserShortcut: Handle = async ({ event, resolve }) => {
  const { pathname, search } = event.url;

  // Check if this is a shortcut link to a user profile
  if (pathname.startsWith('/@')) {
    redirect(308, `/users/${pathname.slice(1)}${search}`);
  }

  // Otherwise, proceed with normal request handling
  return resolve(event);
};

const sanitizeConnectionUrl = (value?: string) => {
  if (!value) {
    return 'connected';
  }

  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return value.replace(/^(\w+:\/\/)(?:[^@/]+@)/, '$1');
  }
};

const stripBase = (pathname: string) => {
  if (!base) return pathname;
  if (pathname === base) return '/';
  return pathname.startsWith(`${base}/`) ? pathname.slice(base.length) : pathname;
};

const handleLegacyShopPaths: Handle = async ({ event, resolve }) => {
  const { pathname, search } = event.url;
  const pathWithoutBase = stripBase(pathname);

  const legacyShopMatch = pathWithoutBase.match(/^\/shops\/([^/]*)\/([^/]+)\/?$/);
  if (legacyShopMatch) {
    const parsed = parseLegacyShopParams(legacyShopMatch[1], legacyShopMatch[2]);

    if (parsed) {
      redirect(
        308,
        `${base}/shops/${parsed.unifiedId}${search ? `${search}&legacy=1` : '?legacy=1'}`
      );
    }
  }

  const legacyAttendanceMatch = pathWithoutBase.match(
    /^\/api\/shops\/([^/]*)\/([^/]+)(\/attendance(?:\/.*)?)$/
  );

  if (legacyAttendanceMatch) {
    const parsed = parseLegacyShopParams(legacyAttendanceMatch[1], legacyAttendanceMatch[2]);
    const shopIdNum = parsed?.unifiedId;

    if (shopIdNum !== undefined) {
      try {
        const body = await event.request.json();
        if (body && typeof body === 'object' && body.games && Array.isArray(body.games)) {
          body.games = body.games.map((game: unknown) => {
            if (game && typeof game === 'object' && 'id' in game && typeof game.id === 'number') {
              return {
                ...game,
                id: Math.floor(game.id / 1000) === shopIdNum ? game.id : shopIdNum * 1000
              };
            }

            return game;
          });

          event.request = new Request(event.request, { body: JSON.stringify(body) });
        }
      } catch {
        // proceed without modification if parsing fails
      }
    }
  }

  return resolve(event);
};

const handleAuth: Handle = async ({ event, resolve }) => {
  const sessionMode = resolveSessionMode(event);

  // A credential failure raised in a `handle` hook is thrown before the oRPC
  // router runs, so the router's `customErrorResponseBodyEncoder` cannot shape
  // it and SvelteKit answers with its HTML error page. API callers were
  // promised the `{ error, message }` envelope, so these two cases have to
  // leave here as JSON instead of as `error()`. `/api/auth/*` is excluded: that
  // surface belongs to better-auth and keeps its own responses.
  const isApiRoute =
    event.url.pathname.startsWith(`${base}/api/`) &&
    !event.url.pathname.startsWith(`${base}/api/auth/`);

  let session: App.Locals['session'] | null;

  try {
    if (sessionMode.kind === 'blocked') {
      error(403, m.access_denied());
    }

    if (sessionMode.kind === 'oauth') {
      session = await resolveOAuthAccessTokenSession(event, sessionMode.requiredScopes);
    } else {
      // better-auth widens `session.ipAddress` to `string | null | undefined`,
      // where `App.Locals['session']` narrows it to `string | null`. The cast
      // used to happen once, at the `event.locals.session` assignment below;
      // now that this variable is annotated it has to happen here instead.
      session = (await auth.api
        .getSession({ headers: event.request.headers })
        .catch(() => null)) as App.Locals['session'] | null;
    }
  } catch (err) {
    if (!isApiRoute || !isHttpError(err)) throw err;

    const message = typeof err.body === 'string' ? err.body : err.body?.message;
    return errorResponse(err.status, message);
  }

  event.locals.session = session as App.Locals['session'];
  event.locals.user = (session?.user as App.Locals['user']) ?? null;

  const shouldPromptForEmail =
    event.request.method === 'GET' &&
    event.request.headers.get('accept')?.includes('text/html') &&
    event.url.searchParams.get(POST_LOGIN_EMAIL_PROMPT_QUERY_PARAM) === '1' &&
    requiresEmailBinding(session?.user);

  if (shouldPromptForEmail) {
    const emailSettingsPath = `${base}${EMAIL_SETTINGS_ROUTE}`;

    if (event.url.pathname !== emailSettingsPath) {
      const redirectTarget = stripPostLoginMarker(event.url);
      const promptUrl = new URL(event.url);
      promptUrl.pathname = emailSettingsPath;
      promptUrl.search = '';
      promptUrl.searchParams.set('prompt', '1');
      promptUrl.searchParams.set('continue', redirectTarget);
      redirect(303, `${promptUrl.pathname}?${promptUrl.searchParams.toString()}`);
    }
  }

  return svelteKitHandler({ event, resolve, auth, building });
};

const handleRequestLogging: Handle = async ({ event, resolve }) => {
  const userAgent = event.request.headers.get('user-agent');

  const detectedIp = getClientIp(event);
  const region = await lookupIpRegion(detectedIp, event.request);
  const user = event.locals.user;

  const method = pc.bold(pc.cyan(event.request.method));

  const path = event.url.pathname;

  const userName = user?.displayName ?? (user?.name ? `@${user?.name}` : 'Anonymous');
  const userDisplay = userName === 'Anonymous' ? pc.gray(userName) : pc.green(userName);

  const ip = detectedIp ? pc.yellow(detectedIp) : pc.gray('direct');
  const regionDisplay = region?.display ?? 'unknown';

  const uaDisplay = pc.dim(pc.gray(userAgent || '-'));

  const sep = pc.dim(pc.gray(' | '));
  const arrow = pc.dim(pc.gray(' → '));

  console.log(
    `${method} ${path}${sep}${userDisplay}${sep}${ip}${arrow}${regionDisplay}${sep}${uaDisplay}`
  );

  return resolve(event);
};

export const handle: Handle = sequence(
  handleCachePolicy,
  handleOptions,
  handleSeo,
  // Auth runs before the locale handlers so the signed-in user's stored
  // locale (handleParaglide) and API scope resolution see `locals.user`.
  handleAuth,
  handleLocaleQuery,
  handleParaglide,
  handleWellKnown,
  handleDiscoverShortcut,
  handleUserShortcut,
  handleLegacyShopPaths,
  handleHeaders,
  handleRequestLogging
);

export const handleError: HandleServerError = reportError;

export const init: ServerInit = async () => {
  if (!building) {
    const mongo = (await import('$lib/db/index.server')).default;
    const meili = await import('$lib/db/meili.server');
    await meili.init(mongo);
    await initDatabase(mongo);
    await initRegionCache(mongo);
    const sms = await import('$lib/sms/index.server');
    await sms.initSmsRegions();
    const redis = (await import('$lib/db/redis.server')).default;
    const oss = getAvailableOSS();
    console.log(
      [
        '                                     _       ',
        '  _ __   ___  __ _ _ __ ___ __ _  __| | ___  ',
        " | '_ \\ / _ \\/ _` | '__/ __/ _` |/ _` |/ _ \\ ",
        ' | | | |  __/ (_| | | | (_| (_| | (_| |  __/ ',
        ' |_| |_|\\___|\\__,_|_|  \\___\\__,_|\\__,_|\\___| ',
        '                                             '
      ].join('\n')
    );
    console.log('=============================================\n|');
    console.log(
      '| Persistent Store:',
      mongo.options.hosts.map((h) => `mongodb://${h.toString()}`).join(', ')
    );
    console.log('| Cache Store:', sanitizeConnectionUrl(redis.options?.url));
    console.log('| Search:', `Meilisearch @ ${meili.default.config.host}`);
    console.log(
      '| OSS:',
      oss ? `${oss.name || 'unknown'} @ ${oss.url || 'unknown'}` : 'Not connected'
    );
    console.log('|\n=============================================');

    // The UGC queues live in this environment's own Redis, so nothing else
    // drains them — dev runs the loop too, or translations never land.
    const { startUgcBackgroundJobs } = await import('$lib/ugc/jobs.server');
    startUgcBackgroundJobs();
    if (!dev) {
      const { startAttendanceStatsReconciler } =
        await import('$lib/endpoints/attendance-stats.server');
      startAttendanceStatsReconciler();
      const { triggerDueDataUpdatesOnBoot } = await import('$lib/admin/data-updates.server');
      triggerDueDataUpdatesOnBoot({
        source: 'startup',
        userName: 'App init'
      }).catch((err) => console.error('[DataUpdates] Boot trigger error:', err));
    }
  }
};
