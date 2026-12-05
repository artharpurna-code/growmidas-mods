// Cache Tracker (Growmidas Mods)
//
// Claude Code re-sends your whole conversation on every request. The provider
// caches that read for a while (roughly 5 minutes on the API default, longer
// on a subscription session) so most requests only pay a tenth of the normal
// input price. Once the cache window lapses, the next request has to write
// the whole conversation back in, at up to double the input price. This mod
// watches that window, warns before a costly rewrite, can keep a big session
// warm on request, and gives you one board of every local session.

import { fmtTokens, fmtMoney, fmtSpan, fmtClock, truncate, fileLeaf, padEnd } from './units.mjs'
import { estimateRequestCost, estimateColdRewrite, totalInputTokens, cacheHitRatio } from './spend.mjs'

const ONE_MINUTE = 60_000
const PULSE_EVERY = 30_000
const BOARD_PANE_ID = 'growmidas-cache-board'

const session = {
  id: '',
  cwd: '',
  label: '',
  model: '',
  lastTouchedAt: 0,
  contextTokens: 0,
  contextWindow: 0,
  spendSoFar: 0,
  windowMinutes: 60,
  windowSource: 'default',
  rewrites: [], // { at, tokens, cost, idleGapMin }
  isWorking: false,
  isWaiting: false,
  waitingReason: '',
  activeTool: '',
  lastTurnEndedAt: 0,
  keepingWarm: false,
  keepWarmUntil: 0,
  pingCount: 0,
  pingSpend: 0,
  planLimits: [],
}

const prefs = { bigSessionTokens: 150_000, askBeforeColdSend: true, warn: true, keepWarmHours: 4 }
const commandNames = { status: 'warmth', keepwarm: 'warmkeep', board: 'sessions', handoff: 'handoff' }

let clockNow = 0
let homeDir = ''
let lastPulseAt = 0
let boardIsOpen = false
let handoffQueued = false
const fleetSightings = [] // this session's view of every session's last pulse
let seenAlerts = new Map()

const HANDOFF_SKILL_PATTERN = /(^|:)session-recap$/
const handoff = { pending: false, excludeTurn: '', text: '', savedPath: '', clearing: false, offerClearAfter: false }

function minutesLeftOnCache() {
  if (!session.lastTouchedAt) return null
  return session.windowMinutes * ONE_MINUTE - (clockNow - session.lastTouchedAt)
}

function cacheState() {
  const left = minutesLeftOnCache()
  if (left === null) return { stage: 'unknown', left: 0 }
  if (session.keepingWarm) return { stage: 'held', left }
  if (left <= 0) return { stage: 'cold', left }
  if (left <= 5 * ONE_MINUTE) return { stage: 'fading', left }
  return { stage: 'warm', left }
}

function snapshot() {
  return {
    id: session.id,
    label: session.label,
    cwd: session.cwd,
    model: session.model,
    activity: session.isWaiting ? 'waiting' : session.isWorking ? 'working' : 'idle',
    waitingReason: session.waitingReason,
    activeTool: session.activeTool,
    contextTokens: session.contextTokens,
    contextWindow: session.contextWindow,
    windowMinutes: session.windowMinutes,
    lastTouchedAt: session.lastTouchedAt,
    keepingWarm: session.keepingWarm,
    keepWarmUntil: session.keepWarmUntil,
    pingCount: session.pingCount,
    pingSpend: session.pingSpend,
    spendSoFar: session.spendSoFar,
    rewriteCount: session.rewrites.length,
    rewriteSpend: session.rewrites.reduce((sum, r) => sum + r.cost, 0),
    at: clockNow,
  }
}

async function registerCommandSafely($, preferredName, fallbackName, spec) {
  try {
    await $.command.register({ ...spec, name: preferredName })
    return preferredName
  } catch {
    try {
      await $.command.register({ ...spec, name: fallbackName })
      return fallbackName
    } catch {
      return null
    }
  }
}

async function pulse($, force) {
  if (!session.id) return
  if (!force && clockNow - lastPulseAt < 5000) return
  lastPulseAt = clockNow
  await $.store.set('gm-cache-pulse:' + session.id, snapshot())
}

async function readFleet($) {
  const keys = (await $.store.keys()).filter((k) => k.startsWith('gm-cache-pulse:'))
  fleetSightings.length = 0
  for (const key of keys) {
    const row = await $.store.get(key)
    if (!row || typeof row !== 'object') continue
    if (row.id === session.id) continue
    if (clockNow - (row.at || 0) > 60 * ONE_MINUTE) {
      await $.store.delete(key)
      continue
    }
    fleetSightings.push({ ...row, stale: clockNow - (row.at || 0) > 3 * ONE_MINUTE })
  }
  fleetSightings.push({ ...snapshot(), self: true })
}

function moneyOrNot(v) {
  return fmtMoney(v)
}

function engageKeepWarm($, hours) {
  session.keepingWarm = true
  session.keepWarmUntil = clockNow + hours * 60 * ONE_MINUTE
  $.ui.toast(`Keeping this session's cache warm until ${fmtClock(session.keepWarmUntil)}.`)
}

function disengageKeepWarm($, why) {
  if (!session.keepingWarm) return
  session.keepingWarm = false
  $.ui.toast(`Keep-warm stopped (${why}). ${session.pingCount} ping(s), ${moneyOrNot(session.pingSpend)}.`, { timeoutMs: 8000 })
}

async function maybeSendKeepWarmPing($) {
  if (!session.keepingWarm) return
  if (clockNow >= session.keepWarmUntil) return disengageKeepWarm($, 'time limit reached')
  if (session.isWorking || !session.lastTouchedAt) return
  const margin = session.windowMinutes >= 60 ? 8 * ONE_MINUTE : 90_000
  if (clockNow - session.lastTouchedAt < session.windowMinutes * ONE_MINUTE - margin) return
  let reply = null
  try {
    reply = await $.model.fork({ prompt: 'growmidas cache-tracker keep-warm ping. Reply with only: ok' })
  } catch {
    reply = null
  }
  if (!reply || !reply.usage) return disengageKeepWarm($, 'the ping got no reply, so the cache may already be cold')
  const usage = reply.usage
  session.pingCount += 1
  session.pingSpend += estimateRequestCost(usage, session.model, session.windowMinutes)
  const wroteInsteadOfRead = (usage.cache_creation_input_tokens || 0) > 0.1 * Math.max(1, usage.cache_read_input_tokens || 0)
  if (wroteInsteadOfRead) return disengageKeepWarm($, `the ping rewrote ${fmtTokens(usage.cache_creation_input_tokens)} tokens instead of reading the cache`)
  session.lastTouchedAt = clockNow
}

function checkForColdFleetWarnings($) {
  if (!prefs.warn) return
  for (const hb of fleetSightings) {
    if (hb.stale || hb.keepingWarm || (hb.contextTokens || 0) < prefs.bigSessionTokens) continue
    const left = hb.lastTouchedAt ? hb.windowMinutes * ONE_MINUTE - (clockNow - hb.lastTouchedAt) : null
    if (left === null || left <= 0 || left > 5 * ONE_MINUTE) continue
    const alertKey = 'fade:' + hb.lastTouchedAt
    if (seenAlerts.get(hb.id) === alertKey) continue
    seenAlerts.set(hb.id, alertKey)
    const cost = moneyOrNot(estimateColdRewrite(hb.contextTokens, hb.model, hb.windowMinutes))
    const who = hb.self ? 'This session' : `"${truncate(hb.label, 60)}"`
    const action = hb.self ? `type /${commandNames.keepwarm} or press 1` : `open /${commandNames.board} to keep it warm`
    $.ui.toast(`${who}: ${fmtTokens(hb.contextTokens)}-token cache fades in ${fmtSpan(left)}. A rewrite would cost about ${cost}. ${action}.`, { timeoutMs: 15000 })
  }
}

function describeStatus() {
  const state = cacheState()
  const lines = [`Cache Tracker: ${fmtTokens(session.contextTokens)} tokens in context on ${session.model || 'unknown model'}, window ${session.windowMinutes}m (${prefs.manualWindow ? 'set by you' : session.windowSource}).`]
  if (state.stage === 'unknown') lines.push('No request yet this session, so warmth is unknown.')
  if (state.stage === 'warm' || state.stage === 'fading') lines.push(`Warm for about ${fmtSpan(state.left)} more.`)
  if (state.stage === 'cold') lines.push(`Went cold ${fmtSpan(-state.left)} ago. The next message rewrites it for about ${moneyOrNot(estimateColdRewrite(session.contextTokens, session.model, session.windowMinutes))}.`)
  if (session.keepingWarm) lines.push(`Keep-warm is on until ${fmtClock(session.keepWarmUntil)}: ${session.pingCount} ping(s), ${moneyOrNot(session.pingSpend)} so far.`)
  if (session.planLimits.length) lines.push(`Plan limits: ${session.planLimits.map((l) => `${l.kind} ${Math.round(l.percentUsed)}%`).join(' · ')}.`)
  lines.push(`Session spend so far: ${moneyOrNot(session.spendSoFar)}. Cold rewrites this session: ${session.rewrites.length}.`)
  lines.push(`Settings: /${commandNames.status} window 5|60|auto, /${commandNames.status} guard on|off, /${commandNames.status} big 150k, /${commandNames.status} warn on|off.`)
  return lines.join('\n')
}

function parseTokenArg(text) {
  const m = String(text || '').trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*([km]?)$/)
  if (!m) return null
  return Math.round(Number(m[1]) * (m[2] === 'm' ? 1e6 : m[2] === 'k' ? 1e3 : 1))
}

async function runHandoffSkill($) {
  if (handoffQueued) {
    $.ui.toast('Handoff already queued.')
    return
  }
  try {
    const commands = await $.command.list()
    const match = commands.find((c) => c.name === 'session-recap') || commands.find((c) => HANDOFF_SKILL_PATTERN.test(c.name))
    if (!match) {
      $.ui.toast('No handoff skill is installed in this session.', { timeoutMs: 8000 })
      return
    }
    handoffQueued = true
    handoff.pending = true
    handoff.excludeTurn = session.isWorking ? '' : ''
    $.ui.invalidate('ui.render')
    $.ui.toast(session.isWorking ? 'Handoff queued: runs once Claude finishes this turn.' : 'Running the handoff.')
    await $.command.run({ command: match.name, args: '' })
  } catch (err) {
    handoff.pending = false
    $.ui.toast('Could not start the handoff: ' + truncate(String(err && err.message ? err.message : err), 100), { timeoutMs: 8000 })
  } finally {
    handoffQueued = false
    $.ui.invalidate('ui.render')
  }
}

function stampForFile(ms) {
  const d = new Date(ms)
  const two = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`
}

async function saveHandoffFile($, body) {
  const project = fileLeaf(session.cwd).replace(/[^A-Za-z0-9-]+/g, '-') || 'session'
  const path = `${homeDir || '.'}/.claude/mods-data/cache-tracker/handoffs/${stampForFile(clockNow)}-${project}-${session.id.slice(0, 8)}.md`.replace(/\\/g, '/')
  await $.fs.write(path, body + '\n')
  return path
}

function stripPreamble(answer) {
  const text = String(answer || '').trim()
  const headingAt = text.indexOf('# Session Handoff')
  return headingAt > 0 ? text.slice(headingAt) : text
}

async function captureHandoffAnswer($, e) {
  handoff.pending = false
  const body = e.reason === 'answer' ? stripPreamble(e.answer) : ''
  if (body.length < 200) {
    $.ui.toast('That turn ended without a usable handoff, so nothing was saved.', { timeoutMs: 8000 })
    return
  }
  handoff.text = body
  try {
    handoff.savedPath = await saveHandoffFile($, body)
  } catch {
    handoff.savedPath = ''
  }
  $.ui.toast(`${handoff.savedPath ? `Handoff saved to ${handoff.savedPath}.` : 'Handoff captured (could not write the backup file).'} Press c on the band, or type /${commandNames.handoff} continue.`, { timeoutMs: 15000 })
  if (handoff.offerClearAfter) {
    handoff.offerClearAfter = false
    $.clock.after(300, () => offerClearAndContinue($).catch(() => {}))
  }
}

async function offerClearAndContinue($) {
  if (!handoff.text) return
  let answer = ''
  try {
    answer = await $.ui.ask('Handoff saved. Clear this chat and continue with it fresh?', ['Clear and continue', 'Keep this chat'])
  } catch {
    return
  }
  if (answer === 'Clear and continue') await clearAndContinue($)
}

async function clearAndContinue($) {
  if (handoff.clearing) return
  if (!handoff.text) {
    $.ui.toast(`No handoff ready. Press h on the band or run /${commandNames.handoff} first.`, { timeoutMs: 8000 })
    return
  }
  if (session.isWorking) {
    $.ui.toast('Claude is still working; try again once this turn ends.', { timeoutMs: 8000 })
    return
  }
  const prompt = `Handoff from my previous session${handoff.savedPath ? ` (saved at ${handoff.savedPath})` : ''}:\n\n${handoff.text}`
  const savedPath = handoff.savedPath
  handoff.clearing = true
  $.ui.invalidate('ui.render')
  try {
    await $.command.run({ command: 'clear', args: '' })
  } catch (err) {
    handoff.clearing = false
    $.ui.invalidate('ui.render')
    $.ui.toast('Could not run /clear: ' + truncate(String(err && err.message ? err.message : err), 100), { timeoutMs: 10000 })
    return
  }
  handoff.text = ''
  handoff.savedPath = ''
  try {
    await $.prompt.submit({ text: prompt, asUser: true })
  } catch {
    try {
      await $.prompt.fill({ text: prompt })
      $.ui.toast('Cleared. The handoff is in the prompt box: press Enter to send it.', { timeoutMs: 10000 })
    } catch {
      $.ui.toast(`Cleared, but the handoff could not be sent.${savedPath ? ` It is saved at ${savedPath}.` : ''}`, { timeoutMs: 10000 })
    }
  } finally {
    handoff.clearing = false
    $.ui.invalidate('ui.render')
  }
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    clockNow = await $.clock.now()
    homeDir = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) || ''
    session.id = await $.session.id()
    session.cwd = await $.session.cwd()
    session.label = fileLeaf(session.cwd)
    session.model = await $.session.model()
    const saved = await $.store.get('gm-cache-prefs')
    if (saved && typeof saved === 'object') Object.assign(prefs, saved)
    commandNames.status = (await registerCommandSafely($, 'warmth', 'gm-warmth', {
      description: 'Cache Tracker: status and settings',
      argumentHint: '[window 5|60|auto] [guard on|off] [big 150k] [warn on|off]',
    })) || commandNames.status
    commandNames.keepwarm = (await registerCommandSafely($, 'warmkeep', 'gm-warmkeep', {
      description: "Keep this session's prompt cache warm (default 4 hours), or /warmkeep off",
      argumentHint: '[hours|off]',
      immediate: true,
    })) || commandNames.keepwarm
    commandNames.board = (await registerCommandSafely($, 'sessions', 'gm-sessions', {
      description: 'Every local Claude Code session: state, context, cache, spend',
      immediate: true,
    })) || commandNames.board
    commandNames.handoff = (await registerCommandSafely($, 'handoff', 'gm-handoff', {
      description: 'Hand off this session, then optionally clear and continue fresh (/handoff continue)',
      argumentHint: '[continue]',
    })) || commandNames.handoff
    $.clock.every(PULSE_EVERY, () => tick($).catch(() => {}))
    await pulse($, true)
    return next(e)
  })

  on('classic.SessionStart', { source: ['clear', 'resume', 'fork'] }, async ($, e, next) => {
    session.lastTouchedAt = 0
    session.keepingWarm = false
    handoff.pending = false
    try {
      session.id = (await $.session.id()) || session.id
    } catch {
      // keep the existing id
    }
    session.label = fileLeaf(session.cwd)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    if (session.id) await $.store.delete('gm-cache-pulse:' + session.id)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    clockNow = await $.clock.now()
    if (session.label === fileLeaf(session.cwd) && e.origin && e.origin.kind === 'composer' && e.text) {
      session.label = fileLeaf(session.cwd) + ' · ' + truncate(e.text, 40)
    }
    if (handoff.text && !handoff.clearing && e.origin && e.origin.kind === 'composer' && !String(e.text || '').trim().startsWith('/')) {
      handoff.text = ''
      handoff.savedPath = ''
      $.ui.invalidate('ui.render')
    }
    const left = minutesLeftOnCache()
    const isCold = left !== null && left <= 0
    const fromPerson = e.origin && (e.origin.kind === 'composer' || e.origin.kind === 'bridge')
    if (!prefs.askBeforeColdSend || !fromPerson || !isCold || session.contextTokens < prefs.bigSessionTokens || e.turnId) return next(e)
    const cost = moneyOrNot(estimateColdRewrite(session.contextTokens, session.model, session.windowMinutes))
    let choice = 'Send anyway'
    try {
      choice = await $.ui.ask(
        `Cache went cold ${fmtSpan(-left)} ago. Sending now rewrites ${fmtTokens(session.contextTokens)} tokens (about ${cost}).`,
        ['Send anyway', 'Compact first', 'Cancel'],
      )
    } catch {
      return next(e)
    }
    if (choice === 'Compact first') {
      try {
        await $.session.compact()
      } catch {
        // compaction refused: fall through and send as typed
      }
      return next(e)
    }
    if (choice === 'Send anyway') return next(e)
    $.ui.toast('Not sent. A short handoff into a fresh session avoids the rewrite.', { timeoutMs: 8000 })
    return { drop: 'Cancelled by cache-tracker before a cold rewrite' }
  })

  on('turn.start', async ($, e, next) => {
    clockNow = await $.clock.now()
    session.isWorking = true
    await pulse($, true)
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const requestStartedAt = await $.clock.now()
    const result = yield* next(e)
    if (e.agentId || !result || !result.usage) return result
    clockNow = await $.clock.now()
    const usage = result.usage
    const total = totalInputTokens(usage)
    const written = usage.cache_creation_input_tokens || 0
    const idleGapMs = session.lastTouchedAt ? requestStartedAt - session.lastTouchedAt : 0
    session.model = usage.model || session.model
    if (session.lastTouchedAt && total > 30_000 && written / total > 0.5) {
      if (!prefs.manualWindow && idleGapMs > 5.5 * ONE_MINUTE && idleGapMs < session.windowMinutes * ONE_MINUTE) {
        session.windowMinutes = 5
        session.windowSource = 'measured'
      }
      session.rewrites.push({ at: clockNow, tokens: written, cost: estimateColdRewrite(written, session.model, session.windowMinutes), idleGapMin: Math.round(idleGapMs / ONE_MINUTE) })
    } else if (session.lastTouchedAt && total > 30_000 && idleGapMs > 5.5 * ONE_MINUTE && cacheHitRatio(usage) > 0.8) {
      if (!prefs.manualWindow) {
        session.windowMinutes = 60
        session.windowSource = 'measured'
      }
    }
    session.contextTokens = total
    session.lastTouchedAt = clockNow
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId) return result
    clockNow = await $.clock.now()
    session.isWorking = false
    session.isWaiting = false
    session.activeTool = ''
    session.lastTurnEndedAt = clockNow
    try {
      const usage = await $.session.usage()
      if (usage.context && usage.context.tokens) session.contextTokens = usage.context.tokens
      if (usage.context && usage.context.window) session.contextWindow = usage.context.window
      if (usage.cost) session.spendSoFar = usage.cost.usd
      if (Array.isArray(usage.rateLimits)) session.planLimits = usage.rateLimits
    } catch {
      // keep the per-request figures already tracked
    }
    if (handoff.pending && e.turnId !== handoff.excludeTurn) await captureHandoffAnswer($, e)
    await pulse($, true)
    $.ui.invalidate('ui.render')
    return result
  })

  on('tool.check', async ($, e, next) => {
    const decision = await next(e)
    if (decision && decision.decision === 'ask' && !session.isWaiting) {
      session.isWaiting = true
      session.waitingReason = 'permission for ' + e.tool
    }
    return decision
  })

  on('tool.call', async ($, e, next) => {
    if (!e.agentId) session.activeTool = e.tool
    if (!e.agentId && e.tool === 'Skill' && HANDOFF_SKILL_PATTERN.test(String(e.skill || ''))) {
      handoff.pending = true
      handoff.excludeTurn = session.isWorking ? session.id : ''
    }
    if (e.tool === 'AskUserQuestion') session.isWaiting = true
    try {
      return await next(e)
    } finally {
      session.isWaiting = false
      session.waitingReason = ''
    }
  })

  on('command.run', { command: ['handoff', 'gm-handoff'] }, async ($, e) => {
    clockNow = await $.clock.now()
    const arg = String(e.args || '').trim().toLowerCase()
    if (arg === 'continue' || arg === 'go') {
      if (!handoff.text) return { text: `No handoff ready yet. Run /${commandNames.handoff} first.` }
      $.clock.after(50, () => clearAndContinue($).catch(() => {}))
      return { text: 'Clearing this chat and continuing with the handoff.' }
    }
    handoff.offerClearAfter = true
    $.clock.after(50, () => runHandoffSkill($).catch(() => {}))
    return { text: 'Running the handoff. Once it finishes you can clear this chat and continue with it.' }
  })

  on('command.run', { command: ['warmth', 'gm-warmth'] }, async ($, e) => {
    clockNow = await $.clock.now()
    const [key, value] = String(e.args || '').trim().toLowerCase().split(/\s+/)
    if (key === 'window') {
      prefs.manualWindow = value === '5' || value === '60'
      session.windowMinutes = value === '5' ? 5 : value === '60' ? 60 : session.windowMinutes
    } else if (key === 'guard' || key === 'warn') {
      prefs[key === 'guard' ? 'askBeforeColdSend' : 'warn'] = value !== 'off'
    } else if (key === 'big') {
      const n = parseTokenArg(value)
      if (n) prefs.bigSessionTokens = n
    }
    if (key) {
      await $.store.set('gm-cache-prefs', prefs)
      $.ui.invalidate('ui.render')
    }
    return { text: describeStatus() }
  })

  on('command.run', { command: ['warmkeep', 'gm-warmkeep'] }, async ($, e) => {
    clockNow = await $.clock.now()
    const arg = String(e.args || '').trim().toLowerCase()
    if (arg === 'off' || (arg === '' && session.keepingWarm)) {
      disengageKeepWarm($, 'turned off')
    } else {
      const hours = Number(arg) > 0 ? Math.min(24, Number(arg)) : prefs.keepWarmHours
      engageKeepWarm($, hours)
    }
    await pulse($, true)
    $.ui.invalidate('ui.render')
    return {}
  })

  on('command.run', { command: ['sessions', 'gm-sessions'] }, async ($, e) => {
    clockNow = await $.clock.now()
    await pulse($, true)
    await readFleet($)
    const surface = await $.session.surface()
    if (!surface) return { text: renderBoardAsText() }
    boardIsOpen = true
    await $.ui.open({ id: BOARD_PANE_ID, title: 'Sessions', focus: true, closeOnEscape: true })
    return {}
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === BOARD_PANE_ID) boardIsOpen = false
    return next(e)
  })

  async function tick($) {
    clockNow = await $.clock.now()
    await maybeSendKeepWarmPing($)
    await pulse($, true)
    await readFleet($)
    checkForColdFleetWarnings($)
    $.ui.invalidate('ui.render')
  }

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const below = await next(e)
    if (e.props && e.props.hasSurvey) return below
    if (!session.lastTouchedAt && !session.keepingWarm) return below
    const { Box, Text, Button } = $.ui.resolve(e)
    const state = cacheState()
    const isBig = session.contextTokens >= prefs.bigSessionTokens
    const left = []
    if (state.stage === 'held') left.push(Text({ color: 'cyan', children: [`◆ held warm · ${session.pingCount} ping${session.pingCount === 1 ? '' : 's'} ${moneyOrNot(session.pingSpend)} · until ${fmtClock(session.keepWarmUntil)}`] }))
    else if (state.stage === 'warm') left.push(Text({ color: 'green', children: [`● cache warm ${fmtSpan(state.left)}`] }))
    else if (state.stage === 'fading') left.push(Text({ color: 'yellow', bold: true, children: [`◑ fading in ${fmtSpan(state.left)}`] }))
    else if (state.stage === 'cold') left.push(Text(isBig ? { color: 'red', bold: true, children: [`○ cold ${fmtSpan(-state.left)}`] } : { dimColor: true, children: [`○ cold ${fmtSpan(-state.left)}`] }))
    left.push(Text({ dimColor: true, children: [` │ ctx ${fmtTokens(session.contextTokens)}`] }))
    left.push(Text(isBig && state.stage === 'cold' ? { color: 'red', children: [` │ rewrite ≈ ${moneyOrNot(estimateColdRewrite(session.contextTokens, session.model, session.windowMinutes))}`] } : { dimColor: true, children: [` │ rewrite ≈ ${moneyOrNot(estimateColdRewrite(session.contextTokens, session.model, session.windowMinutes))}`] }))
    left.push(Text({ dimColor: true, children: [` │ session ${moneyOrNot(session.spendSoFar)}`] }))
    const row = [Box({ flexDirection: 'row', children: left })]
    if (state.stage === 'fading' && isBig) row.push(Button({ key: 'keepwarm', label: 'keep warm', hotkey: '1', plain: true, onPress: async () => { clockNow = await $.clock.now(); engageKeepWarm($, prefs.keepWarmHours); await pulse($, true); $.ui.invalidate('ui.render') } }))
    else if (state.stage === 'held') row.push(Button({ key: 'keepwarm', label: 'stop', hotkey: '1', plain: true, onPress: async () => { clockNow = await $.clock.now(); disengageKeepWarm($, 'turned off'); await pulse($, true); $.ui.invalidate('ui.render') } }))
    const leftSide = Box({ flexDirection: 'row', columnGap: 2, children: row })
    const busy = handoffQueued || handoff.pending
    const handoffButton = Button({ key: 'handoff', label: handoffQueued ? 'handoff queued' : handoff.pending ? 'handoff running' : 'handoff', hotkey: 'h', plain: true, dimColor: busy, onPress: () => runHandoffSkill($) })
    let rightSide = handoffButton
    if (handoff.text || handoff.clearing) {
      const go = Button({ key: 'continue', label: handoff.clearing ? 'clearing' : 'clear and continue', hotkey: 'c', plain: true, onPress: () => clearAndContinue($) })
      rightSide = Box({ flexDirection: 'row', columnGap: 2, children: [go, handoffButton] })
    }
    const mine = Box({ flexDirection: 'row', justifyContent: 'space-between', width: '100%', columnGap: 2, children: [leftSide, rightSide] })
    return Box({ flexDirection: 'column', children: below ? [mine, below] : [mine] })
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== BOARD_PANE_ID) return next(e)
    return renderBoardPane($, e)
  })
}

function renderBoardAsText() {
  const rows = fleetSightings
    .slice()
    .sort((a, b) => (a.activity === 'waiting' ? 0 : a.activity === 'working' ? 1 : 2) - (b.activity === 'waiting' ? 0 : b.activity === 'working' ? 1 : 2))
    .map((hb) => `${padEnd(hb.activity, 9)} ${padEnd(truncate(hb.label, 40), 41)} ${padEnd(fmtTokens(hb.contextTokens), 6)} ${moneyOrNot(hb.spendSoFar)}${hb.self ? '  (this one)' : ''}`)
  return ['Local sessions:', ...rows].join('\n')
}

function renderBoardPane($, e) {
  const { Box, Text, Button } = $.ui.resolve(e)
  const width = Math.max(60, (e.props && e.props.bodyColumns) || 100)
  const labelWidth = Math.max(16, Math.min(44, width - 60))
  const sorted = fleetSightings
    .slice()
    .sort((a, b) => (a.activity === 'waiting' ? 0 : a.activity === 'working' ? 1 : 2) - (b.activity === 'waiting' ? 0 : b.activity === 'working' ? 1 : 2))
  const header = Text({ dimColor: true, children: [`${padEnd('STATE', 10)} ${padEnd('SESSION', labelWidth + 1)} ${padEnd('CONTEXT', 8)} ${padEnd('SPEND', 7)}`] })
  const rows = sorted.map((hb, i) => {
    const stateColor = hb.activity === 'waiting' ? 'magenta' : hb.activity === 'working' ? 'cyan' : undefined
    const line = Box({
      flexDirection: 'row',
      children: [
        Text({ color: stateColor, dimColor: !stateColor, children: [padEnd(hb.activity, 10) + ' '] }),
        Text({ bold: !!hb.self, children: [padEnd(truncate(hb.label || hb.id, labelWidth) + (hb.self ? ' ◂' : ''), labelWidth + 1) + ' '] }),
        Text({ children: [padEnd(fmtTokens(hb.contextTokens), 8) + ' '] }),
        Text({ children: [padEnd(moneyOrNot(hb.spendSoFar), 7)] }),
      ],
    })
    if ((hb.contextTokens || 0) >= prefs.bigSessionTokens && !hb.stale && i < 9) {
      return Box({
        flexDirection: 'row',
        children: [
          line,
          Button({
            key: 'kw-' + hb.id,
            label: hb.keepingWarm ? 'stop' : 'keep warm',
            hotkey: String(i + 1),
            plain: true,
            onPress: async () => {
              clockNow = await $.clock.now()
              if (hb.self) {
                if (session.keepingWarm) disengageKeepWarm($, 'turned off')
                else engageKeepWarm($, prefs.keepWarmHours)
                await pulse($, true)
              } else {
                await $.store.set('gm-cache-command:' + hb.id, { keepWarm: !hb.keepingWarm, at: clockNow })
                $.ui.toast(`Sent to "${truncate(hb.label, 40)}". Applies within 30 seconds.`)
              }
              await readFleet($)
              $.ui.invalidate('ui.render')
            },
          }),
        ],
      })
    }
    return line
  })
  const totalSpend = sorted.reduce((sum, hb) => sum + (hb.spendSoFar || 0), 0)
  const footer = Text({ dimColor: true, children: [`${sorted.length} session${sorted.length === 1 ? '' : 's'} · ${moneyOrNot(totalSpend)} total · Esc closes`] })
  return Box({ flexDirection: 'column', children: [header, ...rows, Text({ children: [' '] }), footer] })
}
