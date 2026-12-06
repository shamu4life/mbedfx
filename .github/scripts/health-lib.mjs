/**
 * THE TWICE-WEEKLY HEALTH CHECK'S JUDGEMENT, kept pure so test/health-check.test.mjs can run it with no
 * network and no GitHub. health-check.mjs does the I/O and calls these; the workflow is
 * .github/workflows/health-check.yml.
 *
 * WHAT COUNTS AS BROKEN, and why the numbers are these:
 *   - A scheduled check that failed more than WEEK_FAIL_RATE of its runs over the last seven days, or the
 *     last STREAK runs in a row. Dailymotion is the floor this has to clear: its row fails about once a
 *     day by design (src/smoke.ts, the cold meta record), roughly 2%, and must never open an issue.
 *     Six in a row is three hours of the half-hourly check failing, long enough that a blip is ruled out.
 *   - The scheduled check itself stopping (no run recorded for STALE_MINUTES), which reads like health
 *     everywhere else because a stopped monitor reports nothing.
 *   - A failure that persisted across two live runs from GitHub's network, a minute apart, which also
 *     covers what the scheduled check cannot see from inside the Worker: DNS, routes, a failed deploy.
 *   - The video container not serving YouTube bytes (`/_clients`), which `/_smoke` cannot see either: it
 *     stayed green through a total container outage in August.
 *   - Either guest domain no longer showing its own site at `/`, or its `d.` name no longer answering a
 *     post with its file.
 *   - A logged-in account that stopped working: an account-pool row (`kind: 'pool'`, src/poolprobe.ts)
 *     whose last POOL_STREAK conclusive probes failed, or more than a fifth (and at least POOL_STREAK) of
 *     the last two days' (POOL_RECENT_DAYS), or whose last two days were all inconclusive. See
 *     POOL_STREAK for why these numbers differ from a check's.
 *
 * EVERY ANSWER IS JUDGED ON WHAT IT SAYS, NEVER ON ITS STATUS. `/_clients` answers HTTP 200 with
 * `ok: false` when the container replies but serves nothing, and a 200 from `/_health` or `/_smoke`
 * that is not the expected report would otherwise read as "nothing failed".
 *
 * AND AN ISSUE IS CLOSED ONLY BY A RUN THAT CHECKED IT (`judged`). A problem being absent means it
 * passed only if it was looked for: when `/_health` does not answer, no scheduled check can fail, and
 * closing every open check issue on the day the site is down would be the worst possible all-clear.
 */

export const WEEK_FAIL_RATE = 0.2
export const MIN_RUNS = 10
export const STREAK = 6
export const STALE_MINUTES = 120
export const LABEL = 'health-check'
export const marker = key => `<!-- health-check:${key} -->`

/** Platform names as the owner says them: Twitter, not "X". */
const NAMES = {
  x: 'Twitter', tt: 'TikTok', ig: 'Instagram', yt: 'YouTube', th: 'Threads', bs: 'Bluesky', rd: 'Reddit',
  fb: 'Facebook', dm: 'Dailymotion', st: 'Streamable', tw: 'Twitch', ms: 'Mastodon', pt: 'PeerTube',
  mk: 'Misskey', im: 'Imgur', pn: 'Pinterest', lm: 'Lemmy',
}
export const platformName = p => NAMES[p] ?? p

const VERDICT_MEANING = {
  'failure-card': 'the card said it could not load the post',
  'no-card': 'no card came back at all',
  'no-video': 'a card came back without a player',
  timeout: 'the render did not finish in 20 s',
  threw: 'the render threw',
  // The account-pool probe's (src/poolprobe.ts). What to DO about each is POOL_FIX, per platform.
  ok: 'the account drew the age-gated item',
  dead: "the platform said the account's session is gone",
  withheld: 'the account works, and the platform kept the gated item from it anyway',
  walled: "the account's cookie jar selected no format for an 18+ video",
  nojar: 'the secret holds no entry this read can use',
  unknown: 'the probe learned nothing about the account (a timeout, a rate limit, an HTML page, the container)',
  capped: 'the spend ceiling was full, so no read was made',
  benched: 'every account was already benched, so no read was made',
}

/**
 * THE ACCOUNT-POOL ROWS' OWN LINE, and why it is not a check's. A check fails by rate (a fifth of 300-odd
 * runs a week) or by STREAK (six, three hours), because a render fails for a hundred reasons and a blip has
 * to be ruled out. A pool row runs four times a day, and only a CONCLUSIVE verdict counts toward it: the
 * platform naming the session as gone, or the account as withheld. Inconclusive probes (a timeout, a 429,
 * an HTML page, a full ceiling) are already left out by src/health.ts, so what is left is not a blip.
 *   - POOL_STREAK: two conclusive failures in a row, at least six hours apart. One is not enough, because
 *     YouTube's `walled` cannot tell a dead jar from YouTube refusing that one extract.
 *   - POOL_RECENT_DAYS / POOL_MIN_RUNS: more than WEEK_FAIL_RATE of the conclusive probes of the last two
 *     UTC days, given at least four, AND at least POOL_STREAK failures among them. This catches a pool of
 *     two with one dead account, where the probe reads one account at a time and the failures alternate
 *     with passes, so the streak never builds. The POOL_STREAK floor is what keeps the rule from opening
 *     an issue on one failure: one of four is already over a fifth (review, 2026-12-05). It is two days and
 *     not the week so that an issue closes within two days of the account being replaced, rather than
 *     staying open until a week of failures has aged out.
 *   - POOL_BLIND: no conclusive probe in the last two UTC days and at least six inconclusive ones (a day
 *     and a half of probes). That is not a dead account, and the issue says so; it is a probe that can no
 *     longer see: the item was deleted or lost its video, or the platform stopped answering this egress.
 *     Judged over the same two days as the rate, not the week, so a pool that passed five days ago and has
 *     said nothing since is caught too (review, 2026-12-05). Without it a rotted item would read as an
 *     account that is simply never judged.
 * A pool row's issue is never opened or closed by GitHub's live run, which does not repeat the probes:
 * each one spends the account, and only the Worker holds the secret.
 */
export const POOL_STREAK = 2
export const POOL_RECENT_DAYS = 2
export const POOL_MIN_RUNS = 4
export const POOL_BLIND = 6

const POOL_SECRET = { x: 'X_ACCOUNTS', ig: 'IG_ACCOUNTS', yt: 'YT_ACCOUNTS' }

/** What the owner does about each conclusive failure, per platform: the first line of the issue. */
const POOL_FIX = {
  'x:dead': "The Twitter account's session is dead: Twitter answered that it is logged out, suspended or locked. Log in to it in a browser, copy its `auth_token` and `ct0` again and reload `X_ACCOUNTS`, or swap in another account (docs/CREDENTIALS.md, \"Getting `auth_token` and `ct0`\").",
  'x:withheld': "The Twitter account works, but Twitter keeps age-gated media from it. The secret is fine; the account's settings are not: give it a birth date more than 18 years back and turn on its sensitive-media setting (docs/CREDENTIALS.md, \"Getting `auth_token` and `ct0`\").",
  'x:nojar': 'No `X_ACCOUNTS` entry holds both `auth_token` and `ct0` in a form a header can carry, so nothing was sent to Twitter. Fix the secret: a trailing newline from a paste is the usual cause (docs/CREDENTIALS.md, "When something is wrong").',
  'ig:dead': "The Instagram account's cookies are dead: Instagram sent the read to a login, checkpoint or suspension page. Log in to the account in a browser, clear any checkpoint it shows, export its cookies again and reload `IG_ACCOUNTS`, or swap in another account (docs/CREDENTIALS.md).",
  'ig:withheld': 'The Instagram account is logged in, but Instagram sent the reel back without its video. That most likely means the account is too young for the wall (25+ walls have been seen). Use an older account; new cookies for this one will not help.',
  'ig:nojar': 'No `IG_ACCOUNTS` jar carries an Instagram `sessionid`, so nothing was sent to Instagram. Export the cookies again while logged in to instagram.com and reload `IG_ACCOUNTS` (docs/CREDENTIALS.md, "When something is wrong").',
  'yt:walled': "The YouTube account's cookie jar selected no format for an 18+ video, while a cookie-free extract of an ordinary video straight after it worked, so the container itself is fine. Either the cookies are dead or YouTube won't show this account age-restricted videos; from here the two look the same. Export cookies from a logged-in, age-confirmed account and reload `YT_ACCOUNTS`, then see \"Rotating\" in docs/CREDENTIALS.md: videos already recorded as walled keep that record until `META_GENERATION` is bumped.",
  'yt:nojar': 'A `YT_ACCOUNTS` entry the probe picked has no `cookies`, so the extract went out without a jar. Fix that entry (docs/CREDENTIALS.md, "Building the JSON").',
}

const pct = (n, d) => (d ? `${Math.round((n / d) * 100)}%` : 'n/a')

/**
 * A `/_health` answer that carries the week: the checks (src/health.ts lists every one, with zeros before
 * the first run, so an empty list is not a week) and the age of the record.
 */
export function readableWeek(health) {
  const h = health?.json
  return !!(health?.ok && h && Array.isArray(h.checks) && h.checks.length > 0 && 'ageMinutes' in h)
}

/**
 * The checks a `/_smoke` answer says failed, as name -> verdict, or null when the answer is not a smoke
 * report (src/worker.ts: `ok`, `checked`, `failed: [{ name, verdict }]`). A missing or renamed list
 * must not read as "nothing failed", and neither may a report that contradicts itself.
 */
export function smokeFailures(json) {
  if (!json || typeof json.checked !== 'number' || json.checked < 1 || !Array.isArray(json.failed)) return null
  if (json.ok !== (json.failed.length === 0)) return null
  const out = new Map()
  for (const f of json.failed) {
    if (!f || typeof f.name !== 'string' || !f.name) return null
    out.set(f.name, typeof f.verdict === 'string' ? f.verdict : 'unknown')
  }
  return out
}

/** `/_clients` answers 200 with `ok: false` when the container replies but serves nothing (src/worker.ts). */
export const containerServing = c => c?.json?.ok === true && Array.isArray(c.json.serving) && c.json.serving.length > 0

/** A guest domain shows the you-stupid site at `/`: a 200 HTML page that mbedfx did not mark as its own. */
const guestRootOk = g => g.root?.status === 200 && /text\/html/.test(g.root?.contentType ?? '') && !g.root?.marked
/** Its `d.` name answers a post with a marked 302 to its own `/_media/` file. */
const guestDOk = g => g.d?.status === 302 && !!g.d?.marked && (g.d?.location ?? '').startsWith(`https://d.${g.host}/_media/`)

/**
 * WHETHER THIS RUN CHECKED A PROBLEM, so that its issue may be closed when the problem is absent. `site`
 * and `clients` are asked every run. The week's problems need the week. A key this file no longer raises
 * is never closed by it.
 *
 * A CHECK'S ISSUE NEEDS EVIDENCE THAT IT PASSED, not an absence of failures: the live run (some issues
 * are opened by it alone), a week recorded within STALE_MINUTES, and at least MIN_RUNS runs of that check
 * in it. Zeros measured nothing. Without this, a week that was never written, one that stopped being
 * written, or a check renamed out of the list all closed their issues as "passed again" (review of PR
 * #105, 2026-10-14) — the false all-clear this file's header says cannot happen.
 */
export function judged(key, { health, live, guests } = {}) {
  if (key === 'site' || key === 'clients') return true
  if (key === 'cron') return readableWeek(health)
  // A POOL ROW'S ISSUE needs a fresh week and a conclusive probe in the last POOL_RECENT_DAYS: an
  // inconclusive probe says nothing either way, and an `ok` from five days ago is not evidence that the
  // account works today. Not the live run, which never probes a pool, and not MIN_RUNS, which is ten probes
  // (two and a half days) and would keep a replaced account's issue open for nothing.
  //
  // A POOL WHOSE ROW IS GONE IS CLOSED, with the reason as the closing comment (planIssues). The row goes
  // when the pool's secret holds no account (or, for YouTube, the deployment has no container), and then
  // nothing will ever probe it again, so judging it "not checked" would leave its issue open forever
  // (review, 2026-12-05). This is the one place a missing row closes anything, and it is safe only because
  // a pool row's absence has exactly that one cause; a smoke check's row never goes, so a renamed check
  // still closes nothing.
  if (key.startsWith('pool:')) {
    if (!readableWeek(health)) return false
    const h = health.json
    if (h.ageMinutes === null || h.ageMinutes > STALE_MINUTES) return false
    const row = h.checks.find(c => c.kind === 'pool' && `pool:${c.name}` === key)
    if (!row) return POOL_GONE
    return recent(row).runs >= 1
  }
  if (key.startsWith('check:')) {
    if (!readableWeek(health) || !live?.ran) return false
    const h = health.json
    if (h.ageMinutes === null || h.ageMinutes > STALE_MINUTES) return false
    const row = h.checks.find(c => `check:${c.name}` === key)
    return !!row && row.runs >= MIN_RUNS
  }
  if (key.startsWith('guest:')) return (guests ?? []).some(g => key === `guest:${g.host}`)
  return false
}

function checkBody(c, liveVerdict, liveRan) {
  const lines = []
  lines.push(`**${platformName(c.platform)}** (check \`${c.name}\`, \`${c.path}\`)`)
  lines.push('')
  if (c.runs) {
    lines.push(`Failed **${c.fail} of ${c.runs}** scheduled runs in the last 7 days (${pct(c.fail, c.runs)}), and the last **${c.streak}** in a row.`)
  } else {
    lines.push('No scheduled run of this check was recorded in the last 7 days.')
  }
  if (c.lastVerdict && c.lastVerdict !== 'ok') {
    lines.push(`Last verdict \`${c.lastVerdict}\` (${VERDICT_MEANING[c.lastVerdict] ?? 'unknown'}) at ${c.lastAt}${c.lastColo ? `, from Cloudflare location \`${c.lastColo}\`` : ''}.`)
  }
  const colos = Object.entries(c.colos ?? {})
  if (colos.length) {
    lines.push(`By Cloudflare location this week: ${colos.map(([k, v]) => `\`${k}\` ${v.fail}/${v.ok + v.fail} failed`).join(', ')}.`)
  }
  lines.push('')
  lines.push('| Day (UTC) | Runs | Failed |')
  lines.push('|---|---|---|')
  for (const d of c.perDay ?? []) lines.push(`| ${d.day} | ${d.ok + d.fail} | ${d.fail} |`)
  lines.push('')
  if (!liveRan) {
    lines.push('The live check from GitHub\'s network did not run, so there is no second vantage point this time.')
  } else if (liveVerdict) {
    lines.push(`**From GitHub's network:** failed twice a minute apart (\`${liveVerdict}\`), so readers are likely affected too.`)
  } else {
    lines.push('**From GitHub\'s network:** passed. When the scheduled run fails and this passes, the break may be specific to where Cloudflare runs the scheduled check rather than what readers see; the locations above say where that was.')
  }
  return lines.join('\n')
}

/** The closing comment for a pool issue whose row has left `/_health` (judged). */
const POOL_GONE = 'Closing: this pool has no row in `/_health` any more, which happens when its secret holds no account (or, for YouTube, when the deployment has no container), so nothing probes it now. If you did not remove the secret on purpose, check that its JSON parses: a malformed secret counts as an empty pool (docs/CREDENTIALS.md, "When something is wrong").'

/**
 * A pool row's probes over the last POOL_RECENT_DAYS UTC days, from `/_health`'s `perDay`: the conclusive
 * ones (`runs`, `fail`) and the rest (`inconclusive`).
 */
function recent(c) {
  const days = (c.perDay ?? []).slice(-POOL_RECENT_DAYS)
  const sum = k => days.reduce((n, d) => n + (d[k] ?? 0), 0)
  return { runs: sum('ok') + sum('fail'), fail: sum('fail'), inconclusive: sum('inconclusive') }
}

/** The issue's title, by the row's last conclusive verdict. Issues are matched by marker, so it may change. */
const POOL_TITLE = {
  dead: (name, secret) => `The ${name} account in ${secret} is dead`,
  withheld: (name, secret) => `${name} is keeping 18+ posts from the account in ${secret}`,
  walled: (name, secret) => `The ${name} account in ${secret} can't play 18+ videos`,
  nojar: (name, secret) => `${secret} holds no account ${name} can use`,
  mixed: (name, secret) => `Some ${name} account probes are failing (${secret})`,
  blind: (name, secret) => `Can't tell whether the ${name} account in ${secret} works`,
}

/**
 * A POOL ROW'S PROBLEM, or null (see POOL_STREAK above for the line). The issue opens with what to do,
 * because the person reading it has one job: fix the account or the secret.
 */
function poolProblem(c) {
  const name = platformName(c.platform)
  const secret = POOL_SECRET[c.platform] ?? 'the pool secret'
  const r = recent(c)
  const streakBad = c.streak >= POOL_STREAK
  const recentBad = r.runs >= POOL_MIN_RUNS && r.fail >= POOL_STREAK && r.fail / r.runs > WEEK_FAIL_RATE
  const blind = r.runs === 0 && r.inconclusive >= POOL_BLIND
  if (!streakBad && !recentBad && !blind) return null
  const lines = []
  lines.push(`**${name} account pool** (row \`${c.name}\`, secret \`${secret}\`, probing \`${c.path}\` every 6 hours)`)
  lines.push('')
  if (blind) {
    lines.push(`**Every probe of this pool in the last ${POOL_RECENT_DAYS} days was inconclusive** (${r.inconclusive}), so this check can't say whether the account works. This is not a verdict on the account. The usual causes: the probe item (\`${c.path}\`) was deleted, lost its video or its age rating, ${name} refuses or rate-limits Cloudflare's egress, or, for YouTube, the video container can't extract anything (\`/_clients\`). On Twitter it can also be Twitter answering the account as if it were logged out (\`NsfwLoggedOut\`), which names no bad token; if the item still works logged in from a browser, try fresh cookies. The item is \`POOL_PROBES\` in src/poolprobe.ts.`)
  } else {
    const fix = POOL_FIX[`${c.platform}:${c.lastVerdict}`]
    if (fix) lines.push(`**${fix}**`)
    else lines.push(`**Some probes of the ${name} pool fail and some pass.** If \`${secret}\` holds more than one account, each probe reads one of them, so one dead account shows as about half the probes failing: check each, or load them one at a time. If you replaced the account in the last ${POOL_RECENT_DAYS} days, the old one's failures are still in this window, and the issue closes once they leave it.`)
  }
  lines.push('')
  if (c.lastVerdict) {
    lines.push(`Last conclusive probe: \`${c.lastVerdict}\` (${VERDICT_MEANING[c.lastVerdict] ?? 'unknown'}) at ${c.lastAt}${c.lastColo ? `, from Cloudflare location \`${c.lastColo}\`` : ''}; ${c.streak} failed in a row.`)
  }
  if (c.probedAt && c.probedVerdict !== c.lastVerdict) {
    lines.push(`Latest probe: \`${c.probedVerdict}\` (${VERDICT_MEANING[c.probedVerdict] ?? 'unknown'}) at ${c.probedAt}.`)
  }
  const verdicts = Object.entries(c.verdicts ?? {}).map(([v, n]) => `\`${v}\` ${n}`).join(', ')
  lines.push(`Last 7 days: ${c.fail} of ${c.runs} conclusive probes failed, plus ${c.inconclusive ?? 0} inconclusive${verdicts ? ` (${verdicts})` : ''}. Last ${POOL_RECENT_DAYS} days: ${r.fail} of ${r.runs} failed.`)
  lines.push('')
  lines.push('| Day (UTC) | Conclusive probes | Failed | Inconclusive |')
  lines.push('|---|---|---|---|')
  for (const d of c.perDay ?? []) lines.push(`| ${d.day} | ${d.ok + d.fail} | ${d.fail} | ${d.inconclusive ?? 0} |`)
  lines.push('')
  lines.push("The probe runs only inside the scheduled check (src/poolprobe.ts), one read of one account every six hours. GitHub's live run does not repeat it: each read spends the account, and only the Worker holds the secret. An inconclusive probe (a timeout, a rate limit, an HTML page, a full ceiling) counts neither way.")
  const title = (blind ? POOL_TITLE.blind : POOL_TITLE[c.lastVerdict] ?? POOL_TITLE.mixed)(name, secret)
  return { key: `pool:${c.name}`, title, body: lines.join('\n') }
}

/**
 * Every problem this run found, each with a stable `key` (one issue per key) and the issue text.
 * `live` is `{ ran, failed: Map(name -> verdict) }`: only checks that failed in BOTH live runs.
 */
// `site` names the checked instance in the issue title (HEALTH_BASE's host, from health-check.mjs). The
// default keeps the public instance's titles as they were; issues are matched by their marker, never by
// title, so a rename cannot orphan an open one.
export function evaluate({ health, live, clients, guests, site = 'mbedfx.app' }) {
  const problems = []
  const liveFailed = live?.failed ?? new Map()

  if (!readableWeek(health)) {
    const liveToo = live && !live.ran ? ` \`/_smoke\` did not answer from GitHub's network either: ${live.error ?? 'no answer'}.` : ''
    const unread = `Without it this run could not judge the scheduled checks, so their open issues were left as they were.${liveToo}`
    problems.push({
      key: 'site', title: `${site} did not answer the health check`,
      body: health?.json
        ? `\`/_health\` answered HTTP ${health.status}, but not with the week's checks:\n\n\`\`\`json\n${JSON.stringify(health.json, null, 2).slice(0, 3000)}\n\`\`\`\n\n${unread}`
        : `\`/_health\` failed: ${health?.error ?? 'no answer'}. ${unread}`,
    })
  } else {
    const h = health.json
    if (h.ageMinutes === null || h.ageMinutes > STALE_MINUTES) {
      problems.push({
        key: 'cron', title: 'The half-hourly check has stopped running',
        body: h.updated
          ? `The last scheduled run was recorded at ${h.updated}, ${h.ageMinutes} minutes ago. It runs every 30 minutes (\`scheduled()\` in src/worker.ts), so it has stopped, or it can no longer write its record to R2.`
          : 'No scheduled run has ever been recorded. If this deploy is new, the first one lands within 30 minutes; otherwise the cron, or its write to R2, is not running.',
      })
    }
    for (const c of h.checks ?? []) {
      // An account-pool row is judged on its own line, and nothing from the live run reaches it.
      if (c.kind === 'pool') {
        const p = poolProblem(c)
        if (p) problems.push(p)
        continue
      }
      const weekBad = c.runs >= MIN_RUNS && c.failRate !== null && c.failRate > WEEK_FAIL_RATE
      const streakBad = c.streak >= STREAK
      const liveVerdict = liveFailed.get(c.name)
      if (weekBad || streakBad || liveVerdict) {
        problems.push({
          key: `check:${c.name}`,
          title: `${platformName(c.platform)} is failing (check ${c.name})`,
          body: checkBody(c, liveVerdict, !!live?.ran),
        })
      }
    }
  }

  // A live failure on a check /_health does not list (it cannot happen today, since both come from
  // SMOKE_CHECKS, but the two endpoints are separate code) still has to be reported somewhere.
  const known = new Set(problems.map(p => p.key))
  for (const [name, verdict] of liveFailed) {
    if (!known.has(`check:${name}`)) {
      problems.push({
        key: `check:${name}`, title: `Check ${name} is failing`,
        body: `Failed twice a minute apart from GitHub's network (\`${verdict}\`: ${VERDICT_MEANING[verdict] ?? 'unknown'}).`,
      })
    }
  }
  if (live && !live.ran && readableWeek(health)) {
    problems.push({
      key: 'site', title: `${site} did not answer the health check`,
      body: `\`/_smoke\` failed from GitHub's network: ${live.error ?? 'no answer'}. The week's record answered, so the Worker is up; this may be a timeout of the live run itself. The open check issues were left as they were, since some are opened by the live run alone.`,
    })
  }

  if (!containerServing(clients)) {
    problems.push({
      key: 'clients', title: 'The video container is not serving YouTube',
      body: `\`/_clients\` answered ${clients?.status ? `HTTP ${clients.status}` : 'nothing'}${clients?.error ? ` (${clients.error})` : ''}${clients?.json ? `:\n\n\`\`\`json\n${JSON.stringify(clients.json, null, 2).slice(0, 3000)}\n\`\`\`` : '.'}\n\nThis checks the container on production egress (container/server.py). \`/_smoke\` cannot see it: it stayed green through a total container outage in August.`,
    })
  }

  for (const g of guests ?? []) {
    const rootOk = guestRootOk(g)
    const dOk = guestDOk(g)
    if (!rootOk || !dOk) {
      problems.push({
        key: `guest:${g.host}`, title: `${g.host} is not working as an embed domain`,
        body: [
          `\`https://${g.host}/\` should be the you-stupid site (200, HTML, no \`x-mbedfx-guest\` mark): ${rootOk ? 'yes' : `got ${JSON.stringify(g.root)}`}.`,
          `\`https://d.${g.host}${g.path}\` should be a 302 to its own \`/_media/\` url, marked \`x-mbedfx-guest: served\`: ${dOk ? 'yes' : `got ${JSON.stringify(g.d)}`}.`,
          '',
          'These domains belong to shamu4life/you-stupid, which hands mbedfx its embed paths over a service binding (src/guesthost.ts). A break here is usually that Worker, its custom domains, or the binding.',
        ].join('\n'),
      })
    }
  }
  // One issue per key, the first wins: `site` can be raised twice above.
  const seen = new Set()
  return problems.filter(p => (seen.has(p.key) ? false : (seen.add(p.key), true)))
}

/** The issue text: the problem, where it came from, and the marker that ties later runs to it. */
export function issueBody(p, runUrl) {
  return `${marker(p.key)}\n${p.body}\n\n---\nFiled by the twice-weekly health check (\`.github/workflows/health-check.yml\`)${runUrl ? `, [this run](${runUrl})` : ''}. It comments here on every run while this stays broken and closes the issue when it passes again.`
}

/**
 * WHAT TO DO WITH THE OPEN ISSUES: comment on the one already open for a problem, open one for a new
 * problem, and close the ones whose problem has gone, if `isJudged(key)` says this run looked; the rest
 * are a `skip`, which writes nothing. With no judgement given nothing is closed, because closing is the
 * one action here that can tell the owner something false. An issue is matched by its marker, never by
 * its title, so editing a title by hand does not make the next run open a duplicate.
 */
export function planIssues(problems, openIssues, runUrl, isJudged = () => false) {
  const byKey = new Map()
  for (const i of openIssues ?? []) {
    const m = /<!-- health-check:([^ ]+) -->/.exec(i.body ?? '')
    if (m && !byKey.has(m[1])) byKey.set(m[1], i.number)
  }
  const actions = []
  for (const p of problems) {
    const body = issueBody(p, runUrl)
    if (byKey.has(p.key)) actions.push({ type: 'comment', number: byKey.get(p.key), body })
    else actions.push({ type: 'create', title: `[health-check] ${p.title}`, body })
  }
  const raised = new Set(problems.map(p => p.key))
  for (const [key, number] of byKey) {
    if (raised.has(key)) continue
    const verdict = isJudged(key)
    if (typeof verdict === 'string') {
      // A judgement that is a sentence is the reason to close, said instead of "passed" (POOL_GONE).
      actions.push({ type: 'resolve', number, body: `${verdict}${runUrl ? ` ([run](${runUrl}))` : ''}` })
    } else if (verdict) {
      actions.push({ type: 'resolve', number, body: `Passed again on this run${runUrl ? ` ([run](${runUrl}))` : ''}. Closing; the next failure opens a new issue.` })
    } else {
      actions.push({ type: 'skip', number, key })
    }
  }
  return actions
}

/** What each vantage point said, so a run page never leaves a reader guessing what was looked at. */
function lookedAt({ health, live, clients, guests }) {
  const h = health?.json
  const week = readableWeek(health)
    ? `read, last scheduled run ${h.ageMinutes ?? 'never'}${h.ageMinutes === null ? '' : ' min ago'}${h.colo ? ` from \`${h.colo}\`` : ''}`
    : `not readable (${health?.error ?? `HTTP ${health?.status}`})`
  const liveLine = !live ? 'not run'
    : !live.ran ? `did not run (${live.error ?? 'no answer'})`
      : live.failed.size ? `failed twice: ${[...live.failed.keys()].join(', ')}` : 'passed'
  const container = containerServing(clients)
    ? `serving ${clients.json.serving.join(', ')}`
    : `not serving (${clients?.error ?? `HTTP ${clients?.status}`})`
  const broken = (guests ?? []).filter(g => !guestRootOk(g) || !guestDOk(g))
  const guestLine = !guests?.length ? 'not checked'
    : broken.length ? `broken: ${broken.map(g => g.host).join(', ')}` : `${guests.length} of ${guests.length} answering`
  return [
    '', '**Looked at**', '',
    `- The scheduled check's week (\`/_health\`): ${week}`,
    `- \`/_smoke\` from GitHub's network: ${liveLine}`,
    `- The video container (\`/_clients\`): ${container}`,
    `- Guest domains: ${guestLine}`,
  ]
}

/** The run's own page: one line per problem or the all-clear, what was looked at, and the week's table. */
export function renderSummary(problems, inputs) {
  const { health } = inputs
  const out = ['## mbedfx health check', '']
  if (!problems.length) out.push('Everything passed.')
  for (const p of problems) out.push(`- **${p.title}** (\`${p.key}\`)`)
  out.push(...lookedAt(inputs))
  if (readableWeek(health)) {
    out.push('', '| Check | Runs (7 d) | Failed | Streak | Last |', '|---|---|---|---|---|')
    for (const c of health.json.checks ?? []) {
      out.push(`| ${platformName(c.platform)} \`${c.name}\` | ${c.runs} | ${pct(c.fail, c.runs)} | ${c.streak} | ${c.lastVerdict ?? '-'} |`)
    }
  }
  return out.join('\n')
}
