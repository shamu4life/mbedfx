import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runMuxJob } from '../src/worker.ts'
import { PHASE_NUMBERS } from '../src/analytics.ts'

/**
 * WHERE A YOUTUBE MUX'S TIME GOES (2026-12-26): the container's `x-mux-phases` header becomes a `phase_times` row
 * (countPhases in src/analytics.ts, _MuxReport in container/server.py). container/test_server.py has the clock.
 *
 * What matters most is what the header may NOT do: fail a mux, change what a failure is called, or put anything but
 * numbers and fixed words in the dataset. NO NETWORK, and every id is made up.
 */
globalThis.fetch = async url => {
  const u = String(url)
  if (u.includes('youtube.com/oembed')) return Response.json({ title: 't', author_name: 'a', author_url: 'https://www.youtube.com/@a' })
  if (u.includes('/youtubei/')) return new Response('offline', { status: 503 })
  throw new Error(`unexpected network call in an offline test: ${u}`)
}
console.error = () => {}

const HEADER = 'loc=ewr14;run=26700;up=26;start=900;api=2400;js=3300;wait=14000;dl=5600;join=500;bytes=16500000;cpu=7100;disk=450;busy=6900;iowait=120;steal=30;throttled=0;limit=100;peers=1'
const video = headers => () => new Response('MP4', { headers: { 'content-type': 'video/mp4', 'content-length': '3', 'x-mux-variant': 'page', 'x-mux-run-ms': '26700', 'x-mux-uptime-s': '26', ...headers } })
const refusal = headers => () => Response.json({ error: 'mux failed', detail: 'ERROR: [youtube] x: Sign in to confirm you’re not a bot.', run_ms: 2300, uptime_s: 3, variant: 'page' }, { status: 502, headers })

async function mux(slotKey, page, ...answers) {
  const rows = []; const slots = []; const store = new Map()
  const env = {
    AE: { writeDataPoint(d) { rows.push(d) } },
    MEDIA_RESOLVER: { getByName: name => ({ fetch: async () => { slots.push(name); return answers[Math.min(slots.length, answers.length) - 1]() } }) },
    MEDIA_CACHE: {
      async head(k) { return store.has(k) ? { size: 3, uploaded: new Date() } : null },
      async put(k, body) { store.set(k, await new Response(body).arrayBuffer()) }, async delete(k) { store.delete(k) },
    },
  }
  const done = await runMuxJob(env, { key: `mux/${slotKey}/0`, slotKey, source: { page } })
  return { done, slots, phases: rows.filter(r => r.blobs[1] === 'phase_times'), stages: rows.filter(r => r.blobs[1] === 'stage_times'), rows }
}
const yt = (id, ...answers) => mux(`yt:${id}`, `https://www.youtube.com/watch?v=${id}`, ...answers)

test('A YOUTUBE MUX WRITES ONE phase_times ROW: the slot it ran on, where that was, and the container\'s numbers in order', async () => {
  const { done, slots, phases } = await yt('phases-aa01', video({ 'x-mux-phases': HEADER }))
  assert.equal(done, true)
  assert.equal(phases.length, 1)
  assert.deepEqual(phases[0].blobs, ['yt', 'phase_times', 'none', `s${slots[0].at(-1)}`, 'ok', 'ewr14', 'first', 'none'])
  assert.deepEqual(phases[0].doubles, [1, 26700, 26, 900, 2400, 3300, 14000, 5600, 500, 16500000, 7100, 450, 6900, 120, 30, 0, 100, 1])
  assert.ok(phases[0].doubles.length <= 20 && phases[0].blobs.length <= 20, 'what one data point can hold')
})

test('THE NAMES ARE THE CONTAINER\'S OWN, or a renamed one would read as -1 for good', () => {
  // The columns are pinned by the row above. This is the other half: server.py really sends every one of them.
  const py = readFileSync(new URL('../container/server.py', import.meta.url), 'utf8')
  const sends = [
    ...py.match(/^_PHASES = \((.*)\)$/m)[1].matchAll(/"(\w+)"/g), ...py.match(/numbers = \{([\s\S]*?)\}\n/)[1].matchAll(/"(\w+)":/g),
    ...py.match(/for name, probe in \((.*)\):$/m)[1].matchAll(/\("(\w+)"/g), ...py.matchAll(/args=\("(\w+)", _probe/g), ...py.match(/out = \{("busy".*)\}$/m)[1].matchAll(/"(\w+)":/g),
    ...py.matchAll(/out\["(throttled)"\]/g),
  ].map(m => m[1])
  assert.deepEqual([...sends].sort(), [...PHASE_NUMBERS].sort())
})

test('A REFUSED TRY AND THE ONE AFTER IT ARE A ROW EACH, on their own slots, and the refusal is still a refusal', async () => {
  const { done, slots, phases, stages } = await yt('phases-aa02', refusal({ 'x-mux-phases': HEADER.replace('run=26700', 'run=2300') }), video({ 'x-mux-phases': HEADER }))
  assert.equal(done, true, 'asked again at once, as before')
  assert.deepEqual(phases.map(r => [r.blobs[3], r.blobs[4], r.blobs[6], r.blobs[7], r.doubles[1]]), [
    [`s${slots[0].at(-1)}`, 'fail', 'first', 'bot', 2300], [`s${slots[1].at(-1)}`, 'ok', 'retry', 'none', 26700],
  ])
  assert.notEqual(phases[0].blobs[3], phases[1].blobs[3])
  assert.deepEqual(stages.map(r => r.blobs.slice(4)), [['fail', 'page', 'first', 'bot'], ['ok', 'page', 'retry', 'none']], 'stage_times is what it was')
})

test('AN OLDER IMAGE SENDS NO HEADER: the same mux, the same stage_times row, and no phase_times row', async () => {
  const { done, phases, stages } = await yt('phases-aa03', video({}))
  assert.deepEqual([done, phases.length, stages.length, stages[0].doubles.slice(0, 3)[2]], [true, 0, 1, 26700])
})

test('A HEADER THAT MAKES NO SENSE COSTS A ROW OR A NUMBER, NEVER THE MUX, and carries nothing into the dataset', async () => {
  const odd = [
    ['garbage', 0], ['', 0], [';;==;=;', 0], ['run=fast;up=1', 0], ['run=-5', 0], ['run=1e9', 0], ['run=99999999999999999999', 0],
    ['run=100;wait=https://rr1.googlevideo.com/x;loc=https://x.example/a', 1], ['run=100;loc=EWR14;video=phases-leak', 1], ['run=100;run=nope', 0],
  ]
  for (const [i, [value, rowsWanted]] of odd.entries()) {
    const { done, phases, rows } = await yt(`phases-ab${String(i).padStart(2, '0')}`, video({ 'x-mux-phases': value }))
    assert.equal(done, true, value)
    assert.equal(phases.length, rowsWanted, value)
    if (rowsWanted) {
      assert.equal(phases[0].blobs[5], 'none', value)
      assert.deepEqual(phases[0].doubles, [1, 100, ...Array(PHASE_NUMBERS.length - 1).fill(-1)], value)
    }
    assert.ok(!/googlevideo|example|leak/.test(JSON.stringify(rows)), value)
  }
})

test('ONLY YOUTUBE HAS THE ROW, whatever another platform\'s container answers with', async () => {
  const { done, phases, stages } = await mux('st:phasesaa04', 'https://streamable.com/phasesaa04', video({ 'x-mux-phases': HEADER }))
  assert.deepEqual([done, phases.length, stages.length], [true, 0, 1])
})
