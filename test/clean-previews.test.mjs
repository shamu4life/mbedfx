import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { appsIn, branchesIn, plan, previewOf } from '../scripts/clean-previews.mjs'

const app = (name, state = 'ready') => ({ id: `id-${name}`, name, state })
const verdicts = (apps, branches) =>
  Object.fromEntries(plan(apps, branches, 'mbedfx').map(a => [a.name, a.verdict]))

test('an application whose branch is gone is deleted, and one whose branch exists is kept', () => {
  const got = verdicts(
    [app('mbedfx_feat-two-cpus_MediaResolver'), app('mbedfx_fix-image-push_MediaResolver')],
    ['main', 'fix/image-push'])
  assert.equal(got['mbedfx_feat-two-cpus_MediaResolver'], 'delete')
  assert.match(got['mbedfx_fix-image-push_MediaResolver'], /^keep, branch fix\/image-push/)
})

test("production's application is never listed, by the name its own config gives it", () => {
  const config = readFileSync(new URL('../wrangler.production.jsonc', import.meta.url), 'utf8')
  const names = [...config.matchAll(/"name": "([^"]*mediaresolver[^"]*)"/gi)].map(m => m[1])
  assert.ok(names.length > 0, 'the production config names its container application')
  for (const name of [...names, 'mbedfx-selfhost-mediaresolver', 'mbedfx_MediaResolver', 'mbedfx-mediaresolver'])
    assert.deepEqual(plan([app(name)], ['main'], 'mbedfx'), [], name)
})

test("another Worker's Previews are left alone", () => {
  for (const name of ['mbedfx-selfhost_feat-x_MediaResolver', 'other_feat-x_MediaResolver', 'mbedfx_feat-x_Other'])
    assert.equal(previewOf(name, 'mbedfx'), null, name)
})

test('one that runs something is kept', () => {
  for (const state of ['active', 'provisioning', 'degraded', undefined])
    assert.match(plan([app('mbedfx_gone_MediaResolver', state ?? null)], ['main'], 'mbedfx')[0].verdict, /^keep, its state/)
})

test('case, dots and underscores in a branch still match its application', () => {
  const branches = ['main', 'chore/ytdlp-2026.12.6', 'Fix/Some_Thing']
  const got = verdicts(
    [app('mbedfx_chore-ytdlp-2026-12-6_MediaResolver'), app('mbedfx_fix-some-thing_MediaResolver')], branches)
  for (const v of Object.values(got)) assert.match(v, /^keep, branch/)
})

test('a long branch keeps an application whose name was shortened or got a digest', () => {
  const branch = 'feat/a-very-long-branch-name-that-cloudflare-shortens-somewhere'
  const got = verdicts([
    app('mbedfx_feat-a-very-long-branch-name-that-clo_MediaResolver'),
    app('mbedfx_feat-a-very-long-branch-name-that-cloudflare-sh_MediaResolver_a1b2c3d4'),
  ], ['main', branch])
  assert.equal(Object.keys(got).length, 2)
  for (const v of Object.values(got)) assert.match(v, /^keep, branch/)
})

test('a short branch does not keep the application of a longer one', () => {
  assert.equal(verdicts([app('mbedfx_fix-a-b_MediaResolver')], ['main', 'fix/a'])['mbedfx_fix-a-b_MediaResolver'], 'delete')
})

test('a branch list without main deletes nothing', () => {
  assert.throws(() => plan([app('mbedfx_gone_MediaResolver')], [], 'mbedfx'), /not trusted/)
  assert.throws(() => plan([app('mbedfx_gone_MediaResolver')], ['feat/x'], 'mbedfx'), /not trusted/)
})

test('it reads what git and wrangler print', () => {
  assert.deepEqual(branchesIn('abc\trefs/heads/main\ndef\trefs/heads/feat/x\n'), ['main', 'feat/x'])
  assert.deepEqual(appsIn('a notice\n[{"name":"n"}]\n'), [{ name: 'n' }])
  assert.throws(() => appsIn('not json'))
})

test('without its arguments it stops before it runs anything', () => {
  const r = spawnSync(process.execPath, [new URL('../scripts/clean-previews.mjs', import.meta.url).pathname],
    { encoding: 'utf8', env: { ...process.env, WORKERS_CI: '1', WORKERS_CI_BRANCH: 'main' } })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /usage/)
})
