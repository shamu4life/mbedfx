/**
 * THE ACCOUNT POOLS FOR AGE-GATED POSTS — reading them, and nothing else.
 *
 * Age gates are the one class of failure this project cannot degrade its way out of. Twitter's
 * TweetTombstone, Instagram's `failure_reason:MA`, and a YouTube video with `age_limit:18` and
 * `formats: 0` are all unreachable credential-free; that was measured on both egresses, and the
 * honest cards those produce are the correct answer WITHOUT accounts, not a bug to be fixed in the
 * fetchers. What changes the answer is being logged in, and nothing else does.
 *
 * WHY PLAINTEXT SECRETS RATHER THAN AN ENCRYPTED BUNDLE. FxEmbed keeps an AES-256-GCM blob decrypted
 * with a key at request time, and this project briefly declared `CREDENTIAL_KEY`/`CREDENTIAL_BUNDLE`
 * to match. That design exists because FxEmbed self-hosts, where the bundle sits on a disk somebody
 * else may read. Ours does not: a Cloudflare Worker secret is encrypted at rest, is not readable back
 * from the dashboard, and is not in the repo. Encrypting it again buys no attacker-resistance and
 * costs a key that has to live in exactly the same place as the thing it protects — plus a bespoke
 * encryption step every time an account is rotated, which is the step most likely to be skipped.
 *
 * ONE SECRET PER PLATFORM, each a JSON array, so the pool size is data rather than code and a third
 * account needs no deploy.
 *
 * WHAT MUST NEVER HAPPEN TO THESE VALUES, and it is the whole reason the reading is isolated in one
 * small module: a cookie or token must never reach a log line, an analytics blob, a card, an error
 * message, or a cache key. `count()` in analytics.ts takes only fixed enum strings, and the container
 * writes its cookie jar to a private temp file it deletes. Nothing here returns a value that is safe
 * to print, so nothing here should ever be handed to something that prints.
 *
 * TWO POOLS ARE SPENT BY THE WORKER ITSELF since 2026-11-29. Instagram's, on a post Instagram has already
 * called age-restricted (igLoggedIn in worker.ts): cookieHeaderFor below turns the jar into the one
 * Cookie header that request sends. And Twitter's, on a tweet X has already called age-restricted
 * (xLoggedIn): twitterSession turns an entry into its Cookie and csrf headers. Either header lives only
 * in that fetch's arguments: the fetcher returns the answer without it, and nothing stores, counts or
 * renders it.
 */

/**
 * ONE ACCOUNT. Every field optional because the three platforms need different artifacts and a pool
 * is validated by its CONSUMER rather than here — see cookiesFor and twitterAccounts.
 *
 * `label` is the only field that is safe to log, and it exists for exactly that: rotating a dead
 * account requires knowing WHICH one died, and the alternative to a nickname is printing a token.
 */
export type Account = {
  /** A nickname for the operator. Never a credential; the only field safe to surface. */
  label?: string
  /** Netscape cookies.txt CONTENTS, for the platforms whose gate is beaten inside yt-dlp. */
  cookies?: string
  /** Twitter's session pair, for the gate that is beaten in the Worker instead. */
  auth_token?: string
  ct0?: string
}

/** The three pools, and the secret each is read from. */
export type CredentialEnv = {
  /** JSON array of Account. Twitter's gate is beaten in the WORKER (GraphQL), not the container. */
  X_ACCOUNTS?: string
  /**
   * JSON array of Account, each wanting `cookies`. Since 2026-11-29 the WORKER spends these on an
   * Instagram age gate (igLoggedIn in worker.ts, one logged-in media read). The container still gets
   * one for its Instagram mux (withCookieJar).
   */
  IG_ACCOUNTS?: string
  /** JSON array of Account. YouTube likewise — see container/server.py's cookie jar. */
  YT_ACCOUNTS?: string
  /** Overflow pools, read after the main one (see OVERFLOW_SUFFIXES). Same shape. */
  X_ACCOUNTS_2?: string
  X_ACCOUNTS_3?: string
  IG_ACCOUNTS_2?: string
  IG_ACCOUNTS_3?: string
  YT_ACCOUNTS_2?: string
  YT_ACCOUNTS_3?: string
}

export type CredentialPlatform = 'x' | 'ig' | 'yt'

const SECRET: Record<CredentialPlatform, keyof CredentialEnv> = {
  x: 'X_ACCOUNTS',
  ig: 'IG_ACCOUNTS',
  yt: 'YT_ACCOUNTS',
}

/**
 * PARSE A POOL, TOTALLY. Every failure is an empty pool, and that is a deliberate refusal to have an
 * opinion: a malformed secret means the age-gated posts keep producing the honest cards they produced
 * before anyone set it, which is exactly the behaviour of an unset secret.
 *
 * IT MUST NOT THROW, and this is the load-bearing property rather than a nicety. These pools are read
 * on the request path for ordinary posts too, so a stray comma in a secret nobody has looked at for a
 * month would otherwise 500 every card on the platform — turning a credential typo into an outage on
 * the one path that has nothing to do with credentials.
 *
 * A NON-ARRAY IS NOT COERCED. A bare object is a plausible thing to paste, and accepting it would
 * mean a pool of one that silently never rotates; refusing is louder, in the only way available here.
 */
export function parseAccounts(raw: unknown): Account[] {
  if (typeof raw !== 'string' || raw.length === 0) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: Account[] = []
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const e = entry as Record<string, unknown>
    const str = (v: unknown): string | undefined =>
      typeof v === 'string' && v.length > 0 ? v : undefined
    const acct: Account = {}
    const label = str(e.label)
    const cookies = str(e.cookies)
    const authToken = str(e.auth_token)
    const ct0 = str(e.ct0)
    if (label !== undefined) acct.label = label
    if (cookies !== undefined) acct.cookies = cookies
    if (authToken !== undefined) acct.auth_token = authToken
    if (ct0 !== undefined) acct.ct0 = ct0
    // An entry carrying no credential at all is not an account. Dropping it here keeps every
    // consumer from having to ask, and keeps `poolSize` honest about what is actually usable.
    if (acct.cookies || acct.auth_token) out.push(acct)
  }
  return out
}

/**
 * OVERFLOW SECRETS, because one secret cannot hold a pool. Cloudflare caps a Worker secret at about
 * 5.1 kB ("Text binding ... exceeds the limit of 5.1 kB", code 10054, hit 2026-11-24). A YouTube cookie
 * jar trimmed to its sign-in cookies is about 2.3 kB, so `YT_ACCOUNTS` holds two accounts at most; a
 * third went into Bitwarden as a spare with nowhere to load it. `YT_ACCOUNTS_2` and `YT_ACCOUNTS_3`
 * (and the same for `ig` and `x`) are read after the main secret and concatenated into one pool, each
 * parsed on its own, so a malformed overflow secret empties only itself (parseAccounts never throws).
 */
export const OVERFLOW_SUFFIXES = ['', '_2', '_3'] as const

/** The pool for one platform, from the secret and its overflows. Empty when unset or unparseable. */
export const accountPool = (env: CredentialEnv, platform: CredentialPlatform): Account[] =>
  OVERFLOW_SUFFIXES.flatMap(suffix => parseAccounts(env[`${SECRET[platform]}${suffix}` as keyof CredentialEnv]))

/**
 * PICK ONE, AT RANDOM PER REQUEST, which is the entire reason a pool is a pool.
 *
 * Round-robin would need state the edge does not share between isolates, and picking the first would
 * put the whole load on one account — the fastest way to get that one account flagged, which costs
 * more than it saves. Random is stateless and spreads well enough at this volume.
 *
 * `pick` is injectable so tests can be deterministic without stubbing global Math.random, which in a
 * suite that runs files concurrently is a shared mutable nobody should be reaching for.
 */
export function pickAccount(pool: Account[], pick: () => number = Math.random): Account | null {
  if (pool.length === 0) return null
  if (pool.length === 1) return pool[0] ?? null
  const i = Math.floor(pick() * pool.length)
  // A pick() of exactly 1 (or a hostile stub) must not index off the end.
  return pool[Math.min(Math.max(i, 0), pool.length - 1)] ?? null
}

/**
 * THE COOKIE JAR FOR A CONTAINER CALL, or null when there is nothing to send.
 *
 * Only `ig` and `yt` can use this: their gates are beaten inside yt-dlp, so the credential has to
 * travel to the container. Twitter's is beaten in the Worker and must NOT be sent — shipping a
 * Twitter session to a subprocess that has no use for it is a pure widening of where it can leak.
 */
export function cookiesFor(
  env: CredentialEnv, platform: CredentialPlatform, pick: () => number = Math.random,
): string | null {
  if (platform === 'x') return null
  const account = pickAccount(accountPool(env, platform), pick)
  return account?.cookies ?? null
}

/**
 * THE Cookie HEADER A NETSCAPE cookies.txt WOULD SEND TO ONE URL, or '' when nothing in it applies.
 * Pure and total. Written for the one jar the Worker spends itself (Instagram's logged-in read,
 * igLoggedIn in worker.ts); every other jar goes to the container whole and yt-dlp reads it there.
 *
 * THE RULES ARE yt-dlp's, so a jar the container accepts means the same thing here. yt-dlp 2026.11.23,
 * `YoutubeDLCookieJar.load` (yt_dlp/cookies.py) and the stdlib cookie policy it sends through:
 *   - A line starting `#HttpOnly_` IS A COOKIE. The prefix is stripped and the rest read as an entry.
 *     This is the rule that matters most: Instagram's `sessionid` is HttpOnly, so every browser export
 *     writes it on such a line, and a reader that skipped every `#` line would drop exactly the cookie
 *     that logs the account in and keep the ones that do not.
 *   - Any other `#` line, and a blank one, is a comment.
 *   - An entry is seven tab-separated fields: domain, subdomains flag, path, secure, expiry, name,
 *     value. Anything else is skipped. yt-dlp prints a skipped line in its warning; this never says
 *     anything about a line, because the line is the credential.
 *   - Expiry 0 or empty is a session cookie and is sent. A past expiry is not (http.cookiejar's
 *     `return_ok_expires`), so a jar that has aged out sends nothing rather than dead cookies.
 *   - The domain matches the host itself or any parent of it, WHATEVER THE SECOND FIELD SAYS. That is
 *     what yt-dlp does, because it sends through http.cookiejar's DefaultCookiePolicy, whose default
 *     `strict_ns_domain` is DomainLiberal: a Netscape cookie goes wherever ("." + host) ends with
 *     ("." + domain), so a host-only `instagram.com` cookie reaches www.instagram.com. A browser would
 *     not send it; matching yt-dlp keeps a jar meaning the same here and in the container. The path is
 *     a prefix of the url's. A secure cookie goes only to https.
 *
 * NAMES AND VALUES ARE CHARSET-CHECKED, AND A COOKIE THAT FAILS IS DROPPED, NEVER REPAIRED. A control
 * character in a header value makes Headers throw, and undici's TypeError quotes the value it refused,
 * so a malformed jar would otherwise put a cookie into an error message. Printable ASCII only, no space
 * and no `;` (which would end the cookie early). Quotes and backslashes stay: Instagram's own `rur`
 * value carries both.
 *
 * ONE COOKIE PER NAME, from the most specific domain. A jar exported from two subdomains can carry
 * `csrftoken` twice, and a browser would send the more specific one first. Sending both would leave
 * Instagram to pick, which is a choice this function can make instead.
 *
 * `nowSec` is a parameter so tests need no clock.
 */
export function cookieHeaderFor(jar: unknown, url: string, nowSec: number): string {
  if (typeof jar !== 'string' || !jar) return ''
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return ''
  }
  const host = u.hostname.toLowerCase()
  const picked = new Map<string, { domain: string; value: string }>()
  for (const raw of jar.split(/\r?\n/)) {
    const line = raw.startsWith('#HttpOnly_') ? raw.slice('#HttpOnly_'.length) : raw
    if (!line.trim() || line.startsWith('#')) continue
    const f = line.split('\t')
    if (f.length !== 7) continue
    const [domainField, , path, secure, expiry, name, value] = f
    const domain = domainField.toLowerCase().replace(/^\./, '')
    if (!domain || !(host === domain || host.endsWith(`.${domain}`))) continue
    if (!u.pathname.startsWith(path || '/')) continue
    if (secure.toUpperCase() === 'TRUE' && u.protocol !== 'https:') continue
    if (expiry && !/^\d+(?:\.\d+)?$/.test(expiry)) continue
    const exp = expiry ? Number(expiry) : 0
    if (exp > 0 && exp <= nowSec) continue
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name) || !/^[\x21-\x3a\x3c-\x7e]*$/.test(value)) continue
    const had = picked.get(name)
    if (!had || domain.length > had.domain.length) picked.set(name, { domain, value })
  }
  return [...picked].map(([name, c]) => `${name}=${c.value}`).join('; ')
}

/** Accounts usable for Twitter's Worker-side path: a session pair, not a cookie jar. */
export const twitterAccounts = (env: CredentialEnv): Account[] =>
  accountPool(env, 'x').filter(a => !!a.auth_token && !!a.ct0)

/**
 * ONE X_ACCOUNTS ENTRY AS THE TWO HEADER VALUES THE LOGGED-IN READ SENDS, or null. Pure and total.
 * `cookie` is `auth_token=…; ct0=…` and `csrf` is the ct0 alone, because X checks that the
 * `x-csrf-token` header equals the ct0 cookie (yt-dlp 2026.11.23 `_set_base_headers` sends exactly that).
 *
 * BOTH VALUES ARE CHARSET-CHECKED, AND A PAIR THAT FAILS IS REFUSED, NEVER REPAIRED, for cookieHeaderFor's
 * reason: Headers throws on a control character and undici's TypeError quotes the value it refused, so a
 * pasted newline would otherwise put the token into an error message. Printable ASCII with no space and
 * no `;`, which would end the cookie early. A refused pair is not an account the read can use, so the
 * read counts `login_nojar` rather than showing X a broken session.
 */
const SESSION_VALUE = /^[\x21-\x3a\x3c-\x7e]+$/
export function twitterSession(a: Account | null | undefined): { cookie: string; csrf: string } | null {
  const token = a?.auth_token
  const ct0 = a?.ct0
  if (typeof token !== 'string' || typeof ct0 !== 'string') return null
  if (!SESSION_VALUE.test(token) || !SESSION_VALUE.test(ct0)) return null
  return { cookie: `auth_token=${token}; ct0=${ct0}`, csrf: ct0 }
}

/**
 * COULD A CONTAINER CALL FOR THIS PLATFORM CARRY A JAR RIGHT NOW?
 *
 * Not "is the secret set" — `accountPool` is already total, so an unparseable secret is an empty pool
 * and answers false here, which is what the caller means. And not `cookiesFor(...) !== null` either:
 * that PICKS one at random, so on a mixed pool it answers differently call to call, and the one caller
 * (the yt meta cache's staleness test in worker.ts) needs a stable answer to a question about the
 * DEPLOYMENT rather than about one request.
 *
 * `'x'` can never be true. Twitter's gate is beaten in the Worker, and `cookiesFor` refuses it outright;
 * a pool of Twitter sessions is not a jar this can send, however many `cookies` fields somebody puts in it.
 *
 * A MIXED POOL (one account with a jar, one with only a session pair) answers true while an individual
 * call may still pick the jar-less entry. That converges rather than looping — the picked-jar-less call
 * writes an unjarred record, which is invalidated once and re-extracted, bounded by the negative cache
 * the same way every other meta miss is — and the alternative, asking per request, would make a cached
 * record's validity depend on a coin flip.
 */
export const jarAvailable = (env: CredentialEnv, platform: CredentialPlatform): boolean =>
  platform !== 'x' && accountPool(env, platform).some(a => !!a.cookies)

/**
 * IS A POOL SET BUT UNUSABLE BY THE CODE THAT WOULD USE IT?
 *
 * The predicate this replaces (`credentialSeamArmed`) was written for exactly the right reason —
 * "a variable that looks live and is inert is worse than one that does not exist" — and then was
 * never called from anywhere, so it made nothing visible at all. This one is counted, in the arm that
 * would have used the credential, so filling a secret and seeing no change is a number rather than a
 * mystery.
 *
 * TRUE IS NOT AN ERROR BY ITSELF. It says only that a pool is set; whether the gate then held is the
 * caller's to count. Twitter's arm does not use this predicate: since 2026-11-29 its pool is spent in the
 * Worker, and its `pool_unused` asks `twitterAccounts` instead, because an entry without the session
 * pair is not an account that read could ever have spent.
 */
export const poolSetButUnused = (env: CredentialEnv, platform: CredentialPlatform): boolean =>
  accountPool(env, platform).length > 0
