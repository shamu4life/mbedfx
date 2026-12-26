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
  assert.equal(object.sleepAfter, 300)
  assert.deepEqual(object.envVars, { IDLE_EXIT_S: '300' })
  const py = readFileSync(new URL('../container/server.py', import.meta.url), 'utf8')
  assert.match(py, /os\.environ\.get\("IDLE_EXIT_S", "0"\)/, 'under the name server.py reads')
})

const gone = () => new Response('Container suddenly disconnected, try again', { status: 500 })
const video = () => new Response('MP4', { headers: { 'content-type': 'video/mp4' } })
const ours = status => () => Response.json({ error: 'internal error' }, { status })
/** Asks once. `runs(n)` is whether the container still runs at the nth look. */
async function ask(answers, runs = () => false) {
  const bodies = []; let looks = 0; let waited = 0
  globalThis.scheduler = { wait: async ms => { waited += ms } }
  const object = new MediaResolver({ container: { get running() { return runs(looks++) } } }, {
    answer: body => { bodies.push(body); return answers[Math.min(bodies.length, answers.length) - 1]() },
  })
  const res = await object.fetch(new Request('http://media-resolver/resolve', { method: 'POST', body: '{"page":"x"}' }))
  return { status: res.status, text: await res.text(), bodies, waited }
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

test('ONCE: a container that keeps disappearing is an error, and the runner\'s schedule goes on from there', async () => {
  const { status, bodies } = await ask([gone])
  assert.deepEqual([status, bodies.length], [500, 2])
})

test('AN ANSWER IS NOT ASKED FOR TWICE: a refusal, a timeout, our own 500, or a pool with no room', async () => {
  for (const answer of [ours(500), ours(502), ours(504), video, () => new Response('There is no Container instance available', { status: 503 })]) {
    assert.equal((await ask([answer, video])).bodies.length, 1, String(answer().status))
  }
})
