import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { applyCachePolicy } from './cache-policy.server';

const request = (method = 'GET') => new Request('https://example.test/', { method });

test('preserves explicit cache policies', () => {
  const response = new Response('body', { headers: { 'Cache-Control': 'public, max-age=60' } });
  assert.equal(applyCachePolicy(request(), response), response);
});

test('HTML is private and varies without duplicating existing fields', () => {
  const response = new Response('body', {
    headers: { 'Content-Type': 'text/html; charset=utf-8', Vary: 'Accept, cookie' }
  });
  const result = applyCachePolicy(request(), response);
  assert.equal(result.headers.get('Cache-Control'), 'private, no-cache');
  assert.equal(result.headers.get('Vary'), 'Accept, cookie, Accept-Language');
});

test('preserves wildcard Vary', () => {
  const response = new Response('body', { headers: { 'Content-Type': 'text/html', Vary: '*' } });
  const result = applyCachePolicy(request('HEAD'), response);
  assert.equal(result.headers.get('Vary'), '*');
  assert.equal(result.headers.get('Cache-Control'), 'private, no-cache');
});

test('defaults errors, mutations and unknown responses to no-store', () => {
  for (const [method, status, contentType] of [
    ['GET', 500, 'text/html'],
    ['POST', 200, 'text/html'],
    ['GET', 404, 'text/plain'],
    ['GET', 200, 'application/json']
  ] as const) {
    const response = new Response('body', { status, headers: { 'Content-Type': contentType } });
    assert.equal(
      applyCachePolicy(request(method), response).headers.get('Cache-Control'),
      'no-store'
    );
  }
});

test('leaves OPTIONS preflight cache policy untouched', () => {
  const response = new Response(null);
  assert.equal(applyCachePolicy(request('OPTIONS'), response), response);
});

test('handles redirects with immutable headers', () => {
  const response = Response.redirect('https://example.test/other');
  assert.equal(applyCachePolicy(request(), response).headers.get('Cache-Control'), 'no-store');
});
