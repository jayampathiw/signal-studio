const FB_API = 'https://graph.facebook.com/v22.0';

/**
 * What a project's Facebook credentials (`FB_PAGE_ID_<ref>` /
 * `FB_ACCESS_TOKEN_<ref>`) really point at, read live from Graph: the page
 * the token belongs to (`/me`) and the token's validity, expiry and scopes
 * (`/debug_token`, which accepts the page token itself as the app token).
 * The token itself is never returned.
 */
export type FacebookPageCheck = {
  pageRef: string;
  configuredPageId?: string;
  tokenPageId?: string;
  pageName?: string;
  tokenValid: boolean;
  // ISO time, or null for a token that never expires.
  tokenExpiresAt?: string | null;
  dataAccessExpiresAt?: string | null;
  scopes?: string[];
  error?: string;
  // Graph itself was unavailable (5xx/429): worth retrying, unlike a bad token.
  temporary?: boolean;
};

type CheckOpts = {
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
};

const unixToIso = (s: unknown) =>
  typeof s === 'number' ? (s === 0 ? null : new Date(s * 1000).toISOString()) : undefined;

export async function checkFacebookPage(
  pageRef: string,
  opts?: CheckOpts,
): Promise<FacebookPageCheck> {
  const env = opts?.env ?? process.env;
  const fetchFn = opts?.fetchFn ?? fetch;
  const configuredPageId = env[`FB_PAGE_ID_${pageRef}`] || undefined;
  const token = env[`FB_ACCESS_TOKEN_${pageRef}`];
  const base = { pageRef, configuredPageId };
  if (!configuredPageId || !token) {
    return {
      ...base,
      tokenValid: false,
      error: `${pageRef} page token missing or invalid (FB_PAGE_ID_${pageRef} / FB_ACCESS_TOKEN_${pageRef} not set)`,
    };
  }

  const auth = { headers: { Authorization: `Bearer ${token}` } };
  const me = await fetchFn(`${FB_API}/me?fields=id,name`, auth);
  if (!me.ok) {
    return {
      ...base,
      tokenValid: false,
      temporary: me.status === 429 || me.status >= 500,
      error: `${pageRef} page token missing or invalid (Graph /me ${me.status}: ${await me.text()})`,
    };
  }
  const page = (await me.json()) as { id?: string; name?: string };
  const result: FacebookPageCheck = {
    ...base,
    tokenPageId: page.id,
    pageName: page.name,
    tokenValid: true,
  };

  const debug = await fetchFn(
    `${FB_API}/debug_token?input_token=${encodeURIComponent(token)}`,
    auth,
  );
  if (debug.ok) {
    const d =
      ((await debug.json()) as { data?: Record<string, unknown> }).data ??
      ({} as Record<string, unknown>);
    result.tokenValid = d.is_valid !== false;
    result.tokenExpiresAt = unixToIso(d.expires_at);
    result.dataAccessExpiresAt = unixToIso(d.data_access_expires_at);
    if (Array.isArray(d.scopes)) result.scopes = d.scopes as string[];
  }
  if (result.tokenPageId !== configuredPageId) {
    result.error = `FB_ACCESS_TOKEN_${pageRef} belongs to page ${result.tokenPageId} ("${result.pageName}"), not FB_PAGE_ID_${pageRef} ${configuredPageId}`;
  }
  return result;
}

export class WrongPageError extends Error {
  readonly retryable = false;
}

/**
 * The last check before anything is posted: the token must be valid and
 * belong to the page the project names. Otherwise nothing is posted and the
 * job fails without retrying (`retryable = false`). There is no fallback to
 * another page's token.
 */
export async function assertFacebookPage(pageRef: string, opts?: CheckOpts): Promise<void> {
  const check = await checkFacebookPage(pageRef, opts);
  if (check.temporary) throw new Error(`Facebook page check failed: ${check.error}`);
  if (check.error || !check.tokenValid) {
    throw new WrongPageError(
      `Not posting: ${check.error ?? `${pageRef} page token missing or invalid`}`,
    );
  }
}
