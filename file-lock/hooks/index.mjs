// File Lock (Growmidas Mods)
//
// Before Claude edits or writes a file, checks whether another open session
// touched that same file recently. If one did, asks: Proceed, Move to a
// worktree (only offered when the file is tracked by git), or Cancel.
//
// Each session keeps a small ledger of files it changed, under
// ~/.claude/mods-data/file-lock/<session-id>.json, and reads the others'
// ledgers before every edit. Nothing is added to the prompt, so it costs no
// tokens.

import { canonicalPath, sessionDisplayName } from './paths.mjs'
import { truncate, fileLeaf, fmtSpan } from './units.mjs'
import { buildMasker } from './redact.mjs'

const ONE_MINUTE = 60_000
const DATA_DIR = '/.claude/mods-data/file-lock'

const settings = {
  enabled: true,
  recentWindowMin: 30,
  staleAfterMin: 15,
  ignoredSubstrings: ['/.claude/projects/', '/.claude/mods-data/'],
}

const ledger = { id: '', cwd: '', title: '', recentEdits: {} }
let homeDir = ''
let dataDir = ''
let clockNow = 0
let commandName = 'filelock'
let hasWrittenLedger = false
let mask = (s) => s
const alreadyAllowed = new Map() // `${pathKey}|${otherSessionId}` -> the edit timestamp the user said yes to
const tally = { asked: 0, proceeded: 0, movedToWorktree: 0, cancelled: 0 }

function ledgerFilePath() {
  return `${dataDir}/${ledger.id}.json`
}

async function writeLedger($, ending) {
  if (!ledger.id || !dataDir) return
  for (const [key, edit] of Object.entries(ledger.recentEdits)) {
    if (clockNow - edit.at > 2 * settings.recentWindowMin * ONE_MINUTE) delete ledger.recentEdits[key]
  }
  if (!hasWrittenLedger && !ending && Object.keys(ledger.recentEdits).length === 0) return
  try {
    await $.fs.write(ledgerFilePath(), JSON.stringify({ id: ledger.id, title: ledger.title, cwd: ledger.cwd, updatedAt: clockNow, ended: !!ending, recentEdits: ending ? {} : ledger.recentEdits }))
    hasWrittenLedger = true
  } catch {
    // locked file: the next edit or heartbeat retries
  }
}

async function readOtherLedgers($) {
  const out = []
  let entries = []
  try {
    entries = await $.fs.list(dataDir)
  } catch {
    return out
  }
  for (const entry of entries) {
    if (!entry.name.endsWith('.json') || entry.name === ledger.id + '.json') continue
    try {
      const other = JSON.parse(await $.fs.read(`${dataDir}/${entry.name}`))
      if (!other || other.ended || clockNow - (other.updatedAt || 0) > settings.staleAfterMin * ONE_MINUTE) continue
      out.push(other)
    } catch {
      // half-written file: next poll will see it
    }
  }
  return out
}

function findCollision(pathKey, otherLedgers) {
  let best = null
  for (const other of otherLedgers) {
    const edit = other.recentEdits && other.recentEdits[pathKey]
    if (!edit || clockNow - edit.at > settings.recentWindowMin * ONE_MINUTE) continue
    if ((alreadyAllowed.get(pathKey + '|' + other.id) || 0) >= edit.at) continue
    if (!best || edit.at > best.at) best = { other, at: edit.at }
  }
  return best
}

function howLongAgo(ms) {
  return ms < ONE_MINUTE ? 'just now' : `${fmtSpan(ms)} ago`
}

async function isGitTracked($, rawPath) {
  try {
    const r = await $.process.run(['git', '-C', ledger.cwd, 'ls-files', '--error-unmatch', '--', rawPath], { timeoutMs: 5000 })
    return r.exitCode === 0
  } catch {
    return false
  }
}

async function askAboutCollision($, rawPath, pathKey, hit) {
  const file = fileLeaf(rawPath)
  const when = howLongAgo(clockNow - hit.at)
  const surfaces = await $.session.surfaces()
  if (!surfaces.length) {
    $.ui.log(`file-lock: another session edited ${file} ${when}; nobody to ask, so the edit went ahead`, { to: 'debug' })
    return null
  }
  const options = ['Proceed']
  if (await isGitTracked($, rawPath)) options.push('Move to a worktree')
  options.push('Cancel')
  tally.asked += 1
  let answer = 'Cancel'
  try {
    const who = `Another open session, "${truncate(mask(sessionDisplayName(hit.other)), 60)}",`
    answer = await $.ui.ask(`${who} edited ${file} ${when}. Edit it here too?`, { options, header: 'File Lock' })
  } catch {
    answer = 'Cancel'
  }
  const what = `another open Claude Code session ("${truncate(sessionDisplayName(hit.other), 80)}") edited ${rawPath} ${when}`
  if (answer === 'Proceed') {
    alreadyAllowed.set(pathKey + '|' + hit.other.id, hit.at)
    tally.proceeded += 1
    return null
  }
  if (answer === 'Move to a worktree') {
    tally.movedToWorktree += 1
    return { deny: `Not edited: ${what}. The user wants this session's work moved into a git worktree so the two sessions stop changing the same files. List the files you already changed here first (they stay in this checkout), then use the EnterWorktree tool and make this change there.` }
  }
  tally.cancelled += 1
  if (answer === 'Cancel') {
    return { deny: `Not edited: ${what}, and the user cancelled this edit. Don't change this file again without asking. Tell the user what you were about to change.` }
  }
  return { deny: `Not edited: ${what}. The user answered: "${truncate(answer, 400)}". Follow that before touching this file again.` }
}

async function statusText($) {
  clockNow = await $.clock.now()
  const others = await readOtherLedgers($)
  const lines = [`File Lock is ${settings.enabled ? 'on' : 'off'}. Before an edit, it asks when another open session changed the same file in the last ${settings.recentWindowMin} minutes.`]
  const busy = others.map((o) => ({ o, n: Object.values(o.recentEdits || {}).filter((e) => clockNow - e.at <= settings.recentWindowMin * ONE_MINUTE).length })).filter((x) => x.n > 0)
  lines.push(busy.length ? `Other open sessions with recent edits: ${busy.map((x) => `"${truncate(mask(sessionDisplayName(x.o)), 40)}" (${x.n})`).join(', ')}.` : 'No other open session has edited a file in that window.')
  lines.push(`This session: asked ${tally.asked}, proceeded ${tally.proceeded}, moved to a worktree ${tally.movedToWorktree}, cancelled ${tally.cancelled}.`)
  lines.push(`Settings: /${commandName} on|off, /${commandName} window <minutes>.`)
  return lines.join('\n')
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    clockNow = await $.clock.now()
    homeDir = ((await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) || '').replace(/\\/g, '/')
    dataDir = homeDir + DATA_DIR
    ledger.id = await $.session.id()
    ledger.cwd = await $.session.cwd()
    const saved = await $.store.get('gm-filelock-settings')
    if (saved && typeof saved === 'object') Object.assign(settings, saved)
    mask = buildMasker({})
    for (const name of ['filelock', 'gm-filelock']) {
      try {
        await $.command.register({ name, description: 'File Lock: asks before editing a file another open session just changed', argumentHint: '[on|off|window <minutes>]', immediate: true })
        commandName = name
        break
      } catch {
        // taken, try the fallback name
      }
    }
    $.clock.every(60000, async () => {
      clockNow = await $.clock.now()
      await writeLedger($)
    })
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    clockNow = await $.clock.now()
    if (hasWrittenLedger) await writeLedger($, true)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (!ledger.title && e.origin && ['composer', 'bridge', 'sdk'].includes(e.origin.kind) && e.text) ledger.title = truncate(e.text, 80)
    return next(e)
  })

  on('tool.call', { tool: ['Edit', 'Write', 'NotebookEdit'] }, async ($, e, next) => {
    if (!settings.enabled || !dataDir) return next(e)
    const rawPath = String(e.file_path || e.notebook_path || '')
    const pathKey = canonicalPath(rawPath, ledger.cwd)
    if (!pathKey || settings.ignoredSubstrings.some((s) => pathKey.includes(s.toLowerCase()))) return next(e)
    clockNow = await $.clock.now()
    const hit = findCollision(pathKey, await readOtherLedgers($))
    if (hit) {
      const refusal = await askAboutCollision($, rawPath, pathKey, hit)
      if (refusal) return refusal
      clockNow = await $.clock.now()
    }
    ledger.recentEdits[pathKey] = { path: rawPath, at: clockNow }
    await writeLedger($)
    return next(e)
  })

  on('command.run', { command: ['filelock', 'gm-filelock'] }, async ($, e) => {
    const [key, value] = String(e.args || '').trim().split(/\s+/)
    const k = (key || '').toLowerCase()
    if (k === 'on' || k === 'off') {
      settings.enabled = k === 'on'
      await $.store.set('gm-filelock-settings', settings)
      return { text: `File Lock ${settings.enabled ? 'on' : 'off'} for every new session (and this one).` }
    }
    if (k === 'window' && Number(value) > 0) {
      settings.recentWindowMin = Math.round(Number(value))
      await $.store.set('gm-filelock-settings', settings)
      return { text: `File Lock now counts another session's edits from the last ${settings.recentWindowMin} minutes.` }
    }
    return { text: await statusText($) }
  })
}
