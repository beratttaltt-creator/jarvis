/**
 * One command to run JARVIS: the bridge (brain) and the Vite dev server (face)
 * together, so a student types `npm start` and nothing else.
 *
 * Two long-running processes normally mean two terminals. This launcher spawns
 * both as children, tags their output so you can tell them apart, and shuts
 * them down together on Ctrl-C — no extra dependency, just Node.
 *
 * Pass --writes to allow JARVIS to take real actions (drive the phone, the
 * browser, send things): `npm start -- --writes`.
 */

import { spawn, spawnSync } from 'node:child_process'
import process from 'node:process'
import { cpSync, existsSync, mkdirSync } from 'node:fs'

/**
 * Put MediaPipe's WebAssembly where the page can actually load it.
 *
 * Hand tracking needs a WASM runtime, and the usual recipe fetches it from a
 * CDN. That fails here twice over. The page's CSP names no CDN in `script-src`,
 * and the runtime arrives as a script — so it is blocked, and the failure
 * surfaces as gesture control simply never starting. And a CDN import is a live
 * supply-chain dependency: executable code, re-resolved on every load, that we
 * do not control and cannot pin against being changed under us.
 *
 * Copying it out of node_modules solves both. It is served from our own origin,
 * so `'self'` covers it; and it is the exact bytes of the version in the
 * lockfile. It stays out of git — 34 MB of build output does not belong in a
 * repository — and is re-copied whenever it is missing, which costs nothing
 * after the first run.
 */
function vendorWasm() {
  const from = 'node_modules/@mediapipe/tasks-vision/wasm'
  const to = 'public/mediapipe'
  if (!existsSync(from)) return // gesture control is optional; carry on without it
  if (existsSync(`${to}/vision_wasm_internal.wasm`)) return
  try {
    mkdirSync(to, { recursive: true })
    cpSync(from, to, { recursive: true })
    console.log('  vendored the hand-tracking runtime into public/mediapipe.')
  } catch (err) {
    console.warn(`  could not vendor the hand-tracking runtime: ${err.message}`)
  }
}

/**
 * Local settings (JARVIS_LANG, JARVIS_ALLOW_WRITES, …) from .env.local, which
 * git ignores. Vite reads the same file for the VITE_* half itself; the bridge
 * does not, so load it here and the child inherits it. A variable already set
 * in the shell wins — loadEnvFile never overwrites.
 */
if (existsSync('.env.local')) {
  try {
    process.loadEnvFile('.env.local')
    console.log('  loaded settings from .env.local')
  } catch (err) {
    console.warn(`  could not read .env.local: ${err.message}`)
  }
}

const writes = process.argv.includes('--writes')

// A dim label per process, so the interleaved logs stay readable.
const paint = (tag, colour) => (line) =>
  line
    .toString()
    .split('\n')
    .filter((l) => l.length)
    .map((l) => `\x1b[${colour}m${tag}\x1b[0m ${l}`)
    .join('\n')

const children = []

function run(name, command, args, colour, env, onExit) {
  const label = paint(name, colour)
  const child = spawn(command, args, {
    env: { ...process.env, ...env },
    shell: false,
  })
  child.stdout.on('data', (d) => process.stdout.write(label(d) + '\n'))
  child.stderr.on('data', (d) => process.stderr.write(label(d) + '\n'))
  child.on('exit', (code) => {
    const i = children.indexOf(child)
    if (i >= 0) children.splice(i, 1)
    // A bridge restarting for a self-update is replaced, not mourned.
    if (!stopping && onExit?.(code)) return
    // If either half dies the other is useless, so take the whole thing down
    // rather than leave a half-running app that looks alive but cannot answer.
    console.log(`\x1b[${colour}m${name}\x1b[0m exited (${code}); stopping the rest.`)
    shutdown(code ?? 0)
  })
  children.push(child)
  return child
}

/**
 * The bridge, kept alive across self-updates.
 *
 * Exit code 75 is the bridge asking to be replaced: JARVIS changed his own
 * code and the new version has to be loaded (bridge/selfupdate.mjs). Anything
 * else still stops everything, as before — with one exception. If a bridge that
 * was just restarted for an update dies straight away, the update broke it; if
 * the newest commit is one JARVIS made ("jarvis: …"), revert it and try again,
 * so a bad self-edit cannot leave him unable to start.
 */
const RESTART_CODE = 75
const CRASH_WINDOW_MS = 20_000

function startBridge(env, { afterUpdate = false, rolledBack = false } = {}) {
  const started = Date.now()
  run('bridge', 'node', ['bridge/server.mjs'], '36', env, (code) => {
    if (code === RESTART_CODE) {
      console.log('\x1b[36mbridge\x1b[0m restarting with the updated code')
      startBridge(env, { afterUpdate: true })
      return true
    }
    // Only a real crash (non-zero exit code) counts. A signal — Ctrl-C reaches
    // the bridge directly, as part of the terminal's process group — gives
    // null, and must never revert a commit on its way out.
    const crashed = typeof code === 'number' && code !== 0
    const early = Date.now() - started < CRASH_WINDOW_MS
    if (afterUpdate && crashed && early && !rolledBack && revertSelfEdit()) {
      startBridge(env, { afterUpdate: true, rolledBack: true })
      return true
    }
    return false
  })
}

function revertSelfEdit() {
  const head = spawnSync('git', ['log', '-1', '--format=%s'], { encoding: 'utf8' })
  const subject = head.stdout?.trim() ?? ''
  if (!subject.startsWith('jarvis:')) return false
  console.warn(`\x1b[36mbridge\x1b[0m failed after "${subject}" — reverting it`)
  const res = spawnSync('git', ['revert', '--no-edit', 'HEAD'], { encoding: 'utf8' })
  if (res.status !== 0) {
    console.warn(`  revert failed: ${res.stderr?.trim()}`)
    return false
  }
  return true
}

let stopping = false
function shutdown(code) {
  if (stopping) return
  stopping = true
  for (const c of children) {
    try {
      c.kill('SIGTERM')
    } catch {
      /* already gone */
    }
  }
  setTimeout(() => process.exit(code), 300)
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))

/**
 * Tell the bridge which port the face will actually be on.
 *
 * The bridge only trusts WebSocket origins on localhost:5173-5199 and
 * 4173-4199, which is the right default — a socket that any local page can open
 * is a socket that drives every MCP server on the machine. But a launcher that
 * assigns a port outside that range produces the single most confusing failure
 * this project has: the interface loads, the reactor spins, the microphone
 * hears you, and the brain answers nothing, because the handshake is being 403'd
 * somewhere neither half reports. Passing the port through closes that gap
 * without widening what the bridge trusts by default.
 */
const port = process.env.PORT
const bridgeEnv = writes ? { JARVIS_ALLOW_WRITES: '1' } : {}
if (port) {
  bridgeEnv.JARVIS_ALLOWED_ORIGINS = `http://localhost:${port},http://127.0.0.1:${port}`
  console.log(`  serving the face on port ${port}; the bridge will accept it.\n`)
}

vendorWasm()

console.log('\nJ.A.R.V.I.S. starting — the brain and the face.\n')
startBridge(bridgeEnv)
// npm is a shell script on most systems; call the vite binary directly so we do
// not need shell:true (which would break the argument handling above).
run('face', process.execPath, ['node_modules/vite/bin/vite.js'], '35', {})

console.log(
  '\nWhen it says the dev server is ready, open the URL it prints in Chrome,\n' +
    'click INITIALISE, and say "Hey Jarvis". Ctrl-C stops everything.\n',
)
