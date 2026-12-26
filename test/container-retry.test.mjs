import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'

/**
 * A CONTAINER THAT GOES AWAY UNDER A REQUEST GETS ONE MORE TRY (2026-12-26, src/container.ts). Containers really sleep
 * since that day, so a request can meet one on its way out, and a rollout can take one that is working.
 *
 * The library itself is stood in for: its base class answers what each test says, as @cloudflare/containers 0.3.7
 * does in containerFetch.
 */
registerHooks({
  resolve: (spec, ctx, next) => (spec === '@cloudflare/containers'
    ? { url: 'data:text/javascript,export class Container{constructor(ctx,env){this.ctx=ctx;this.env=env}async fetch(req){return this.env.answer(await req.text())}}', shortCircuit: true }
    : next(spec, ctx)),
})
const { MediaResolver } = await import('../src/container.ts')

test('THE CONTAINER IS TOLD HOW LONG TO STAY, by the one number that also sets the library\'s timer', () => {
  const object = new MediaResolver({}, {})
  assert.ok(object.sleepAfter > 0)
  assert.deepEqual(object.envVars, { IDLE_EXIT_S: String(object.sleepAfter) })
  const py = readFileSync(new URL('../container/server.py', import.meta.url), 'utf8')
  assert.match(py, /os\.environ\.get\("IDLE_EXIT_S", "0"\)/, 'under the name server.py reads')
})

const gone = () => new Response('Container suddenly disconnected, try again', { status: 500 })
const video = () => new Response('MP4', { headers: { 'content-type': 'video/mp4' } })
const ours = status => () => Response.json({ error: 'internal error' }, { status })
/** Asks once. `runs(n)` is whether the container still runs at the nth look. */
async function ask(answers, runs = () => false) {
  const bodies = []; const rows = []; let looks = 0; let waited = 0
  globalThis.scheduler = { wait: async ms => { waited += ms } }
  const object = new MediaResolver({ container: { get running() { return runs(looks++) } } }, {
    AE: { writeDataPoint: row => rows.push(row) },
    answer: body => { bodies.push(body); return answers[Math.min(bodies.length, answers.length) - 1]() },
  })
  const res = await object.fetch(new Request('http://media-resolver/resolve', { method: 'POST', body: '{"page":"x"}' }))
  return { status: res.status, text: await res.text(), bodies, waited, rows }
}

test('A REQUEST WHOSE CONTAINER DISAPPEARED IS ASKED AGAIN, whole, and the reader sees only the second answer', async () => {
  const { status, text, bodies } = await ask([gone, video])
  assert.deepEqual([status, text], [200, 'MP4'])
  assert.deepEqual(bodies, ['{"page":"x"}', '{"page":"x"}'])
})

test('IT WAITS FOR THE OLD ONE TO BE GONE, but not for ever', async () => {
  assert.equal((await ask([gone, video], look => look < 3)).waited, 900)
  const stuck = await ask([gone, video], () => true)
  assert.deepEqual([stuck.waited, stuck.bodies.length], [3000, 2])
})

test('TWO REQUESTS THAT LOST THE SAME CONTAINER both go on when the next one is up, and neither takes it for the old one', async () => {
  let up = true; const sleepers = []
  globalThis.scheduler = { wait: () => new Promise(wake => sleepers.push(wake)) }
  const answers = [gone, gone]
  const object = new MediaResolver({ container: { get running() { return up } } }, {
    answer: () => {
      if (answers.length) return answers.shift()()
      if (!up) { up = true; object.onStart() }   // as the library does, once the port answers
      return video()
    },
  })
  const settle = () => new Promise(r => setImmediate(r))
  const both = [1, 2].map(() => object.fetch(new Request('http://media-resolver/resolve', { method: 'POST', body: '{}' })))
  await settle()
  assert.equal(sleepers.length, 2, 'both wait for the old one to go')
  up = false
  for (const wake of sleepers.splice(0)) { wake(); await settle() }   // the first starts the next one before the second looks
  assert.equal(sleepers.length, 0, 'the second does not wait for the new one to go')
  assert.deepEqual((await Promise.all(both)).map(r => r.status), [200, 200])
})

test('A CONTAINER THAT WILL NOT START IS NOT STARTED TWICE: the library has already tried for 20 s', async () => {
  const failed = () => new Response('Failed to start container: the port did not open', { status: 500 })
  const { status, text, bodies } = await ask([failed, video])
  assert.deepEqual([status, text, bodies.length], [500, 'Failed to start container: the port did not open', 1])
})

test('A SECOND TRY THAT WORKS IS COUNTED, once and without what was asked for', async () => {
  assert.deepEqual((await ask([gone, video])).rows, [{ blobs: ['none', 'container_again', 'none'], doubles: [1] }])
  for (const answers of [[video], [gone], [gone, ours(502)]]) assert.deepEqual((await ask(answers)).rows, [])
})

test('ONCE: a container that keeps disappearing is an error, and the runner\'s schedule goes on from there', async () => {
  const { status, bodies } = await ask([gone])
  assert.deepEqual([status, bodies.length], [500, 2])
})

test('AN ANSWER IS NOT ASKED FOR TWICE: a refusal, a timeout, our own 500, or a pool with no room', async () => {
  for (const answer of [ours(500), ours(502), ours(504), video, () => new Response('There is no Container instance available', { status: 503 })]) {
    assert.equal((await ask([answer, video])).bodies.length, 1, String(answer().status))
  }
})
