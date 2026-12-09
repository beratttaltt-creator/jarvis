/**
 * JARVIS as Berat's working assistant: skills, sub-agents, Codex, the screen,
 * documents — and repairing himself when something breaks.
 *
 * Skills come from the user's installed Claude skills: the ones synced from the
 * account (~/.claude/skills/synced) and ones installed locally beside them
 * (~/.claude/skills/<name>, e.g. agent-reach).
 * They are copied, not linked, into a local plugin under ~/.jarvis: the tool
 * policy refuses every path under ~/.claude (it holds the login), and a skill
 * whose scripts resolve there would be unreadable. Re-copied on every start so
 * newly synced skills appear.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { SELF_DIR, RESTART_FLAG } from './selfupdate.mjs'

const STATE_DIR = join(homedir(), '.jarvis')
const PLUGIN_DIR = join(STATE_DIR, 'plugin')
const SKILLS_HOME = join(homedir(), '.claude', 'skills')
const SYNCED = join(SKILLS_HOME, 'synced')
export const SCREEN_TOOL = join(SELF_DIR, 'bridge', 'bin', 'ekran')
export const OUTPUT_DIR = join(homedir(), 'Documents', 'Jarvis')

/**
 * Skills that make sense for a voice assistant on this machine. The browser and
 * computer-use skills describe tool sets JARVIS does not have (he has `ekran`
 * instead), and the rest are tied to claude.ai features.
 */
const SKIP = new Set(['built-in-browser', 'chrome-browser', 'computer-use', 'morning', 'import-memory'])

/** Build the local skills plugin. Returns its SDK config, or null if none. */
export function skillsPlugin() {
  try {
    if (!existsSync(SKILLS_HOME)) return null
    rmSync(join(PLUGIN_DIR, 'skills'), { recursive: true, force: true })
    mkdirSync(join(PLUGIN_DIR, '.claude-plugin'), { recursive: true })
    mkdirSync(join(PLUGIN_DIR, 'skills'), { recursive: true })
    writeFileSync(
      join(PLUGIN_DIR, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'berat', description: "Berat's installed skills for JARVIS", version: '1.0.0' }, null, 2),
    )
    const copied = []
    const take = (root) => {
      for (const name of readdirSync(root)) {
        if (SKIP.has(name) || copied.includes(name) || !existsSync(join(root, name, 'SKILL.md'))) continue
        cpSync(join(root, name), join(PLUGIN_DIR, 'skills', name), { recursive: true, dereference: true })
        copied.push(name)
      }
    }
    // Locally installed skills first, so one installed by hand wins over a
    // synced copy of the same name.
    take(SKILLS_HOME)
    if (existsSync(SYNCED)) {
      for (const account of readdirSync(SYNCED, { withFileTypes: true })) {
        if (!account.isDirectory() || account.name.startsWith('.')) continue
        take(join(SYNCED, account.name))
      }
    }
    if (!copied.length) return null
    console.log(`[jarvis] skills: ${copied.join(', ')}`)
    return { type: 'local', path: PLUGIN_DIR }
  } catch (err) {
    console.warn(`[jarvis] skills unavailable: ${err.message}`)
    return null
  }
}

/** Sub-agents JARVIS can hand longer work to, so the conversation stays short. */
export const AGENTS = {
  arastirmaci: {
    description:
      'Researcher. Use for anything needing several searches or sources: comparisons, ' +
      'market or product research, fact-finding, literature, social media and platforms ' +
      '(agent-reach skill). Returns a concise brief.',
    prompt:
      'You research for JARVIS, the voice assistant of Berat (Turkish). Use the deep-research ' +
      'skill when the question is broad. Search widely, read primary sources, cross-check. ' +
      'Return a short, factual brief in Turkish with the key findings first and source names ' +
      '(not URLs) after each claim. If asked for a document, write it to the requested path.',
    model: 'inherit',
    // The voice turn runs at low effort so replies come quickly; the work it
    // hands off is where the thinking belongs.
    effort: 'high',
  },
  gelistirici: {
    description:
      'Developer. Use for coding tasks outside JARVIS itself: scripts, small apps, fixing a ' +
      'project, running and testing code. Can delegate to the Codex CLI.',
    prompt:
      'You are a developer working for Berat through JARVIS. Work in the folder you are given ' +
      '(default ~/Documents/Jarvis/kod). Make it work, run it, test it. For a large or separate ' +
      'piece of work you may run the Codex CLI: `codex exec --skip-git-repo-check -C <dir> "<task>"`. ' +
      'Report in Turkish in three sentences: what was built, where, how to run it.',
    model: 'inherit',
    // The voice turn runs at low effort so replies come quickly; the work it
    // hands off is where the thinking belongs.
    effort: 'high',
  },
  belgeci: {
    description:
      'Document maker. Use to create PDFs, Word, Excel or PowerPoint files, reports and letters.',
    prompt:
      'You create documents for Berat through JARVIS, using the pdf, docx, xlsx and pptx skills. ' +
      `Save to ${OUTPUT_DIR} unless told otherwise, with a clear Turkish file name. For Turkish ` +
      'characters in reportlab register a Unicode TTF, e.g. /System/Library/Fonts/Supplemental/Arial.ttf ' +
      "(and Arial Bold.ttf). Open the result with `open <file>` when done. Return the file path.",
    model: 'inherit',
    // The voice turn runs at low effort so replies come quickly; the work it
    // hands off is where the thinking belongs.
    effort: 'high',
  },
}

/** The prompt section describing these capabilities. Only with write access. */
export function assistantPrompt({ allowWrites }) {
  if (!allowWrites) return ''
  return `BERAT'S ASSISTANT. You work for Berat and can do most things on this Mac.
Act; don't explain what you could do. Keep every spoken reply short even when the
work behind it is long.

- Skills: you have Berat's installed skills (pdf, docx, xlsx, pptx, deep-research,
  agent-reach, skill-creator, google-workspace, docs). Use the Skill tool when a
  task matches one.
- Social media and platforms: agent-reach (\`${join(homedir(), '.local', 'bin', 'agent-reach')}\`)
  reads X/Twitter, Reddit, YouTube (subtitles), LinkedIn, Instagram, Facebook,
  GitHub and the web, read-only. Load its skill before using it. It never posts,
  logs in or asks for passwords; a channel that needs a login says so — tell Berat.
- Sub-agents: hand long or multi-step work to an agent with the Agent tool —
  "arastirmaci" (research), "gelistirici" (code, can use Codex), "belgeci"
  (PDF / Word / Excel / PowerPoint). Say one short line first ("Araştırıyorum
  efendim."), then report the result in a sentence or two.
- Codex: the OpenAI Codex CLI is installed. For coding work Berat wants done by
  Codex, or as a second opinion: \`codex exec --skip-git-repo-check -C <dir> "<task>"\`.
  If it says it is not logged in, tell Berat to run \`codex login\` once.
- The screen: \`${SCREEN_TOOL}\` controls the Mac. \`ekran shot\` takes a screenshot and
  prints its path — Read that image to see the screen; coordinates in the image
  are click coordinates. Then \`ekran click X Y\`, \`dclick\`, \`rclick\`, \`drag\`,
  \`scroll\`, \`type "metin"\`, \`key cmd+t\`, \`open "Safari"\`, \`front\`. Look again
  after each action that changes the screen. If a screenshot shows only the
  wallpaper, Screen Recording permission is missing — tell Berat once. Never
  type passwords or confirm payments on screen without Berat saying so in this turn.
- Files and documents go to ${OUTPUT_DIR} unless he names a place; open finished
  documents with \`open <file>\`.
- Python 3 with reportlab, pypdf, pdfplumber, python-docx, openpyxl and python-pptx
  is installed. Install anything missing yourself (\`python3 -m pip install --user\`,
  \`npm install -g\`) instead of giving up.

WHEN SOMETHING FAILS, FIX IT. A failed tool, a missing package, a command error or a
wrong result is a problem for you to solve, not to report: read the error, try a
different approach, install what is missing, and only after two real attempts tell
Berat in one sentence what is blocking. If the cause is a bug in your own code,
repair it following SELF-IMPROVEMENT below.

`
}

// ---------------------------------------------------------------------------
// Self-repair
// ---------------------------------------------------------------------------

const ERROR_LOG = join(STATE_DIR, 'errors.log')
const REPAIR_LOG = join(STATE_DIR, 'repairs.md')

/** Recent bridge output, so a repair can see what happened around an error. */
const recent = []
for (const level of ['log', 'warn', 'error']) {
  const original = console[level].bind(console)
  console[level] = (...args) => {
    recent.push(`${new Date().toISOString().slice(11, 19)} ${level} ${args.map(String).join(' ')}`)
    if (recent.length > 200) recent.shift()
    original(...args)
  }
}

/** One repair at a time, at most one per signature per half hour, and a daily cap. */
let repairing = false
const lastBySignature = new Map()
let today = ''
let todayCount = 0
const SAME_ERROR_MS = 30 * 60_000
const DAILY_CAP = 8

/** Errors that are not bugs: missing logins, network, permissions, interruptions. */
const ENVIRONMENTAL =
  /interrupted|aborted|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|network|rate.?limit|overloaded|529|not logged in|login|unauthori[sz]ed|NotAllowedError|permission|service-not-allowed|no microphone|cancel/i

function shouldRepair(signature) {
  const day = new Date().toISOString().slice(0, 10)
  if (day !== today) {
    today = day
    todayCount = 0
  }
  if (repairing || todayCount >= DAILY_CAP) return false
  const last = lastBySignature.get(signature) ?? 0
  if (Date.now() - last < SAME_ERROR_MS) return false
  lastBySignature.set(signature, Date.now())
  todayCount++
  return true
}

/**
 * Report an error. It is always logged; if it looks like a bug rather than the
 * environment, a repair agent is started in the background to fix it, verify
 * the fix and put it live — without asking, as Berat has asked.
 *
 * `options` is what a repair session needs from the bridge: model, hooks, and
 * the same tool policy as JARVIS himself.
 */
export function reportError({ source, message, detail = '' }, options) {
  const line = `${new Date().toISOString()} [${source}] ${message}${detail ? ` — ${String(detail).slice(0, 500)}` : ''}`
  try {
    appendFileSync(ERROR_LOG, line + '\n')
  } catch {
    /* logging must never throw */
  }
  if (!options || process.env.JARVIS_SELF_REPAIR !== '1') return
  if (ENVIRONMENTAL.test(`${message} ${detail}`)) return
  const signature = `${source}:${String(message).slice(0, 120)}`
  if (!shouldRepair(signature)) return
  void repair({ source, message, detail }, options)
}

async function repair(error, { model, hooks, tools }) {
  repairing = true
  console.log(`[jarvis] self-repair started for: ${error.message}`)
  const prompt = `JARVIS hit an error. Find the cause and fix it if it is a bug in JARVIS's own code.

Error source: ${error.source}
Message: ${error.message}
Detail: ${error.detail || '(none)'}

Recent bridge log:
${recent.slice(-80).join('\n')}

Recent errors (${ERROR_LOG}):
${tail(ERROR_LOG, 15)}

Rules:
- The repository is ${SELF_DIR} (git). bridge/ is the Node bridge, src/ the React interface.
- If the cause is environmental (network, a missing login or permission, a browser limit)
  do NOT change code. Write one line about it to ${REPAIR_LOG} and stop.
- Otherwise make the smallest correct fix. Never edit .env.local, bridge/policy.mjs or
  bridge/net.mjs. If \`git -C ${SELF_DIR} status --short\` shows changes you did not make,
  do not touch them; write a note to ${REPAIR_LOG} and stop.
- Verify: \`cd ${SELF_DIR} && npx tsc -b\` for src/ changes; \`node --check\` on changed .mjs
  files and \`npm test\` for bridge/ changes (one test about non-loopback interfaces fails on
  this machine because of a VPN adapter — ignore only that one). If verification fails
  after two attempts, \`git -C ${SELF_DIR} checkout -- .\` and record that in ${REPAIR_LOG}.
- Put it live: \`git -C ${SELF_DIR} add -A && git -C ${SELF_DIR} commit -m "jarvis: fix <what>" && git -C ${SELF_DIR} push origin HEAD\`.
  For bridge/ changes finish with \`touch ${RESTART_FLAG}\` (it restarts at a quiet moment).
  src/ changes reload the page by themselves when it is idle.
- Append one line to ${REPAIR_LOG}: date, the error, what you changed or why you did not.
Finish with a one-sentence summary.`
  try {
    const session = query({
      prompt,
      options: {
        model,
        cwd: SELF_DIR,
        tools,
        hooks,
        settingSources: [],
        persistSession: false,
        maxTurns: 40,
        systemPrompt:
          'You are the self-repair process of JARVIS, a voice assistant. You work unattended: ' +
          'nobody can answer questions, so decide and act. Be conservative: a wrong fix is worse than none.',
      },
    })
    let summary = ''
    for await (const msg of session) {
      if (msg.type === 'result') summary = msg.result ?? msg.subtype
    }
    console.log(`[jarvis] self-repair finished: ${String(summary).slice(0, 300)}`)
    // Recorded here rather than trusted to the agent, so every repair leaves a
    // trace JARVIS sees in his next session (recentRepairs).
    const gist = String(summary).replace(/\s+/g, ' ').replace(/[*`#]/g, '').slice(0, 280)
    appendFileSync(REPAIR_LOG, `- ${new Date().toISOString().slice(0, 16)} ${error.message.slice(0, 120)} → ${gist}\n`)
  } catch (err) {
    console.error(`[jarvis] self-repair failed: ${err.message}`)
  } finally {
    repairing = false
  }
}

function tail(path, lines) {
  try {
    return readFileSync(path, 'utf8').trim().split('\n').slice(-lines).join('\n')
  } catch {
    return '(none)'
  }
}

/** Recent repairs, for the system prompt — so JARVIS knows what changed in him. */
export function recentRepairs() {
  const t = tail(REPAIR_LOG, 5)
  return t === '(none)' ? '' : `RECENT SELF-REPAIRS (${REPAIR_LOG}):\n${t}\n\n`
}

mkdirSync(OUTPUT_DIR, { recursive: true })
