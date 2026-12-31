// DELETES THE CONTAINER APPLICATIONS THAT DELETED PREVIEWS LEAVE BEHIND.
//
// Workers Builds makes a Preview for every branch, and each Preview with a container gets a container application of
// its own, `{worker}_{branch slug}_{class}`. Deleting the branch deletes the Preview, and the application stays
// (https://developers.cloudflare.com/workers/previews/resources/#container-application-cleanup). An idle one runs
// nothing, but on 2026-12-27 there were fifteen of them next to the real one.
//
// It runs at the end of mbedfx.app's deploy command in Workers Builds:
//
//   npx wrangler deploy -c wrangler.production.jsonc && (node scripts/clean-previews.mjs --worker mbedfx \
//     --repo https://github.com/shamu4life/mbedfx || true)
//
// GitHub deletes a branch when its pull request is merged, so the deploy of that merge finds the application without
// its branch. `|| true` because the Worker is already live by then, and this must not turn its build red.
//
// IT DELETES ONLY WHAT IT CAN NAME. The application has to belong to a Preview of this Worker, its branch has to be
// gone, and it has to run nothing. Production's application has no branch in its name and never matches. If GitHub
// doesn't answer, or answers without `main`, nothing is deleted.
//
// Anywhere but in Workers Builds on `main` it prints what it would do and changes nothing.
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const CLASS = 'MediaResolver'

/** A branch and its slug differ in case and punctuation only, so neither counts here. */
const plain = s => s.toLowerCase().replace(/[^a-z0-9]/g, '')

/**
 * Cloudflare shortens long names and may add a digest, so a long branch claims every application that starts the way
 * it does. That can leave one behind. It can't delete one that is in use.
 */
const LONG = 30
const claims = (branch, preview) => {
  const b = plain(branch)
  const p = plain(preview)
  return b === p || (b.length > LONG && p.startsWith(b.slice(0, LONG)))
}

/** The branch part of a Preview's application name, or null for any other application. */
export function previewOf(name, worker) {
  const start = `${worker}_`
  if (typeof name !== 'string' || !name.startsWith(start)) return null
  // The class ends the name, and a digest can follow it.
  const m = name.slice(start.length).match(new RegExp(`^(.+)_${CLASS}(?:_[A-Za-z0-9]+)?$`))
  return m ? m[1] : null
}

/** What to do with each Preview application: `delete`, or the reason to keep it. */
export function plan(apps, branches, worker) {
  if (!branches.includes('main')) throw new Error('the branch list has no main in it, so it is not trusted')
  return apps.flatMap(app => {
    const preview = previewOf(app.name, worker)
    if (preview === null) return []
    const branch = branches.find(b => claims(b, preview))
    const verdict = branch ? `keep, branch ${branch} exists`
      : app.state !== 'ready' ? `keep, its state is ${app.state}`
        : 'delete'
    return [{ id: app.id, name: app.name, verdict }]
  })
}

/** The branch names in the output of `git ls-remote --heads`. */
export const branchesIn = out => out.split('\n').map(l => l.split('\trefs/heads/')[1]?.trim()).filter(Boolean)

/** wrangler may print a notice before its JSON. */
export const appsIn = out => JSON.parse(out.slice(out.indexOf('[')))

const run = (cmd, args) =>
  execFileSync(cmd, args, { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'inherit'] })

function main() {
  const { values } = parseArgs({ options: { worker: { type: 'string' }, repo: { type: 'string' } } })
  if (!values.worker || !values.repo) throw new Error('usage: clean-previews.mjs --worker <name> --repo <url>')
  const live = process.env.WORKERS_CI === '1' && process.env.WORKERS_CI_BRANCH === 'main'
  // The applications first: a branch pushed in between is then in the list that is read second.
  const apps = appsIn(run('npx', ['wrangler', 'containers', 'list', '--json']))
  const branches = branchesIn(run('git', ['ls-remote', '--heads', values.repo]))
  const found = plan(apps, branches, values.worker)
  if (!found.length) console.log('clean-previews: no Preview container applications')
  for (const { id, name, verdict } of found) {
    console.log(`clean-previews: ${name}: ${verdict}${verdict === 'delete' && !live ? ' (dry run)' : ''}`)
    if (verdict !== 'delete' || !live) continue
    try {
      run('npx', ['wrangler', 'containers', 'delete', id])
    } catch (e) {
      console.error(`clean-previews: could not delete ${name}: ${e.message}`)
    }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main()
