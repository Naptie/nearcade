import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createServer } from 'vite';
import type { HomeStatsResponse } from './home-stats.server';

test('home stats cache isolates locales and clears all localized entries', async () => {
  const mocks: Record<string, string> = {
    '$lib/db/redis.server': `
      export const entries = new Map();
      export const ensureConnected = async () => {};
      export default {
        async get(key) { return entries.get(key) ?? null; },
        async set(key, value) { entries.set(key, value); },
        async del(keys) { for (const key of keys) entries.delete(key); }
      };
    `,
    '$lib/paraglide/runtime': `export const getLocale = () => 'en'; export const locales = ['en', 'zh', 'ja'];`,
    '$lib/constants': `export const METRO_RANKING_RADIUS_OPTIONS = []; export const RANKING_RADIUS_OPTIONS = []; export const metroRankingSortKey = () => '';`,
    '$lib/regions/utils.server': `export const expandRegionHierarchyWithNames = async () => [];`
  };
  const server = await createServer({
    configFile: false,
    appType: 'custom',
    server: { middlewareMode: true },
    plugins: [
      {
        name: 'home-stats-test-mocks',
        resolveId(id) {
          if (id in mocks) return `\0mock:${id}`;
        },
        load(id) {
          if (id.startsWith('\0mock:')) return mocks[id.slice(6)];
        }
      }
    ]
  });

  try {
    const cache = await server.ssrLoadModule('/src/lib/utils/home-stats.server.ts');
    const stats = (shops: number): HomeStatsResponse => ({
      totals: { shops, machines: 0, users: 0 },
      region: {},
      campus: {},
      metro: {}
    });

    await cache.writeHomeStatsCache(stats(1), 'en');
    await cache.writeHomeStatsCache(stats(2), 'zh');
    assert.equal((await cache.readHomeStatsCache('en')).stats.totals.shops, 1);
    assert.equal((await cache.readHomeStatsCache('zh')).stats.totals.shops, 2);
    assert.equal(await cache.readHomeStatsCache('ja'), null);
    assert.equal(cache.pickLocalizedName({ en: 'English', zh: '中文' }, 'fallback', 'zh'), '中文');

    await cache.clearHomeStatsCache();
    assert.equal(await cache.readHomeStatsCache('en'), null);
    assert.equal(await cache.readHomeStatsCache('zh'), null);
    await cache.writeHomeStatsCache(stats(3), 'ja');
    assert.equal((await cache.readHomeStatsCache('ja')).stats.totals.shops, 3);
  } finally {
    await server.close();
  }
});
