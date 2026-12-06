import assert from 'node:assert/strict';
import { test } from 'node:test';

import { assertFacebookPage, checkFacebookPage } from './facebook-page.ts';

function graph(me: { id: string; name: string } | { status: number }, debug?: object) {
  const calls: string[] = [];
  const fetchFn = (async (url: string) => {
    calls.push(url);
    if (url.includes('/me?')) {
      return 'status' in me
        ? new Response('{"error":{"code":190}}', { status: me.status })
        : new Response(JSON.stringify(me));
    }
    return new Response(JSON.stringify({ data: debug ?? {} }));
  }) as typeof fetch;
  return { fetchFn, calls };
}

const env = { FB_PAGE_ID_VI: '1149687218219932', FB_ACCESS_TOKEN_VI: 'tok-vi' };

test('checkFacebookPage: reports the page, expiry and scopes, never the token', async () => {
  const { fetchFn } = graph(
    { id: '1149687218219932', name: 'Vivere in Italia' },
    {
      is_valid: true,
      expires_at: 0,
      data_access_expires_at: 1800859772,
      scopes: ['pages_manage_posts'],
    },
  );
  const check = await checkFacebookPage('VI', { env, fetchFn });
  assert.deepEqual(check, {
    pageRef: 'VI',
    configuredPageId: '1149687218219932',
    tokenPageId: '1149687218219932',
    pageName: 'Vivere in Italia',
    tokenValid: true,
    tokenExpiresAt: null,
    dataAccessExpiresAt: new Date(1800859772 * 1000).toISOString(),
    scopes: ['pages_manage_posts'],
  });
  assert.ok(!JSON.stringify(check).includes('tok-vi'));
});

test('assertFacebookPage: a token for another page is refused and not retried', async () => {
  const { fetchFn } = graph({ id: '1120408947821948', name: "France Aujourd'hui" });
  await assert.rejects(
    () => assertFacebookPage('VI', { env, fetchFn }),
    (err: Error & { retryable?: boolean }) =>
      /belongs to page 1120408947821948/.test(err.message) && err.retryable === false,
  );
});

test('assertFacebookPage: a missing token fails without trying another page', async () => {
  const { fetchFn, calls } = graph({ id: 'x', name: 'x' });
  await assert.rejects(
    () =>
      assertFacebookPage('VI', {
        env: { FB_PAGE_ID_FR: '1', FB_ACCESS_TOKEN_FR: 'tok-fr', FB_PAGE_ID_VI: '2' },
        fetchFn,
      }),
    (err: Error & { retryable?: boolean }) =>
      /VI page token missing or invalid/.test(err.message) && err.retryable === false,
  );
  assert.equal(calls.length, 0);
});

test('assertFacebookPage: an expired token is refused; a Graph outage stays retryable', async () => {
  await assert.rejects(
    () => assertFacebookPage('VI', { env, fetchFn: graph({ status: 400 }).fetchFn }),
    (err: Error & { retryable?: boolean }) =>
      /VI page token missing or invalid/.test(err.message) && err.retryable === false,
  );
  await assert.rejects(
    () => assertFacebookPage('VI', { env, fetchFn: graph({ status: 503 }).fetchFn }),
    (err: Error & { retryable?: boolean }) => err.retryable === undefined,
  );
});
