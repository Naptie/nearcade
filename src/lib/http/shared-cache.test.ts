import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { isLocallyCacheable, isPublicCacheable } from './shared-cache';

test('only caches explicitly public responses in shared runtime caches', () => {
  for (const [status, policy, expected] of [
    [200, 'public, max-age=60', true],
    [200, 'private, no-cache', false],
    [200, 'public, no-store', false],
    [200, 'public, no-cache="set-cookie"', false],
    [200, '', false],
    [500, 'public, max-age=60', false]
  ] as const) {
    const response = new Response('body', { status, headers: { 'Cache-Control': policy } });
    assert.equal(isPublicCacheable(response), expected);
  }
});

test('allows private no-cache pages for offline fallback but never stores no-store', () => {
  assert.equal(
    isLocallyCacheable(
      new Response('page', {
        headers: { 'Content-Type': 'text/html', 'Cache-Control': 'private, no-cache' }
      })
    ),
    true
  );
  assert.equal(
    isLocallyCacheable(
      new Response('sensitive', {
        headers: { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }
      })
    ),
    false
  );
  assert.equal(isLocallyCacheable(new Response('error', { status: 500 })), false);
  assert.equal(
    isLocallyCacheable(
      new Response('json', {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-cache' }
      })
    ),
    false
  );
});
