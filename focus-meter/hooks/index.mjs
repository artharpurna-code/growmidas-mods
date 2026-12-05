// Focus Meter (Growmidas Mods)
//
// Type /focus <what done looks like> and Claude plans the work as a sized
// task checklist through this mod's own tool, then marks tasks started and
// done as it goes. The band above the prompt turns that into a progress bar,
// an elapsed-time readout, and a pace-based ETA. /focuslist opens a pane with
// this session's checklist and every other local session's focus goal.

import { fmtSpan, fmtClock, truncate, progressBar, fileLeaf } from './units.mjs'
import { buildMasker } from './redact.mjs'
import {
  newChecklist,
  applyChecklistAction,
  progressOf,
  estimatedFinish,
  isStopWord,
  normalizeTaskList,
  CHECKLIST_TOOL_SPEC,
  planInstruction,
  planReminder,
  strictModeDenial,
} from './checklist.mjs'

const PANE_ID = 'growmidas-focus-pane'
const RECENT_WINDOW_MS = 10 * 60_000
const OTHERS_WINDOW_MS = 12 * 3_600_000
const NUDGE_AFTER_CALLS = 4
const WRITE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit'])
const DATA_DIR = '/.claude/mods-data/focus-meter'

let checklist = null
let sessionId = ''
let homeDir = ''
let cwd = ''
let clockNow = 0
let toolName = 'mcp__focus-meter__checklist'
let commandName = 'focus'
let listCommandName = 'focuslist'
let settings = { strictPlanning: false }
let bandHidden = false
let nudgeSent = false
let unplannedToolCalls = 0
let pendingStart = null
let paneOpen = false
let othersCache = []
let mask = (s) => s

function fileFor(id) {
  return `${homeDir}${DATA_DIR}/${id}.json`
}

function isRecentlyFinished(c) {
  return c && c.status !== 'running' && c.endedAt && clockNow - c.endedAt < RECENT_WINDOW_MS
}

async function persist($) {
  if (!checklist || !sessionId) return
  checklist.updatedAt = clockNow
  try {
    await $.fs.write(fileFor(sessionId), JSON.stringify({ ...checklist, label: fileLeaf(cwd) }))
  } catch {
    // the pane falls back to showing this session alone
  }
}

async function restoreIfAny($) {
  try {
    const path = fileFor(sessionId)
    if (!(await $.fs.exists(path))) return
    const saved = JSON.parse(await $.fs.read(path))
    if (saved && Array.isArray(saved.tasks) && clockNow - (saved.updatedAt || 0) < 24 * 3_600_000) checklist = saved
  } catch {
    checklist = null
  }
}

async function loadOthers($) {
  const dir = homeDir + DATA_DIR
  const found = []
  try {
    for (const entry of await $.fs.list(dir)) {
      if (entry.kind !== 'file' || !entry.name.endsWith('.json') || entry.name === sessionId + '.json') continue
      if (clockNow - (entry.mtimeMs || 0) > OTHERS_WINDOW_MS) continue
      try {
        const c = JSON.parse(await $.fs.read(dir + '/' + entry.name))
        if (c && Array.isArray(c.tasks)) found.push(c)
      } catch {
        // a file another session is writing right now
      }
    }
  } catch {
    // directory doesn't exist yet
  }
  othersCache = found.sort((a, b) => (a.status === 'running' ? 0 : 1) - (b.status === 'running' ? 0 : 1) || b.updatedAt - a.updatedAt)
}

async function registerCommandSafely($, preferred, fallback, spec) {
  try {
    await $.command.register({ ...spec, name: preferred })
    return preferred
  } catch {
    try {
      await $.command.register({ ...spec, name: fallback })
      return fallback
    } catch {
      return null
    }
  }
}

async function startChecklist($, condition, kind = 'goal') {
  checklist = newChecklist({ sessionId, condition, now: clockNow, cwd, kind })
  bandHidden = false
  nudgeSent = false
  unplannedToolCalls = 0
  pendingStart = null
  await persist($)
  $.ui.invalidate('ui.render')
}

async function stopChecklist($, status) {
  if (!checklist || checklist.status !== 'running') return
  checklist.status = status
  checklist.endedAt = clockNow
  checklist.isActive = false
  await persist($)
  $.ui.invalidate('ui.render')
}

async function finishChecklist($, how) {
  if (!checklist || checklist.status !== 'running') return
  checklist.status = 'met'
  checklist.endedAt = clockNow
  checklist.isActive = false
  checklist.finishedBy = how
  await persist($)
  $.ui.toast(`${checklist.kind === 'plan' ? 'Plan' : 'Focus goal'} done in ${fmtSpan(checklist.endedAt - checklist.startedAt)}: ${truncate(mask(checklist.title), 60)}`)
  $.ui.invalidate('ui.render')
}

async function serveChecklistTool($, e) {
  clockNow = await $.clock.now()
  const action = String(e.action || 'show').toLowerCase()
  const firstTask = normalizeTaskList(e.tasks)[0]
  if (!checklist || (checklist.status !== 'running' && (action === 'plan' || action === 'add'))) {
    if (!firstTask) return { result: 'Focus Meter: no checklist in this session yet. Call with action "plan" and the tasks first, each { "title": "...", "size": "S" | "M" | "L" }.' }
    checklist = newChecklist({ sessionId, condition: firstTask.title, now: clockNow, cwd, kind: 'plan' })
    bandHidden = false
  }
  const assignedTo = e.assignedTo ? String(e.assignedTo) : ''
  const r = applyChecklistAction(checklist, e, { now: clockNow, assignedTo })
  if (r.ok) {
    await persist($)
    $.ui.invalidate('ui.render')
  }
  return { result: r.text }
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    clockNow = await $.clock.now()
    homeDir = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) || ''
    sessionId = await $.session.id()
    cwd = await $.session.cwd()
    const saved = await $.store.get('gm-focus-settings')
    if (saved && typeof saved === 'object') settings = { ...settings, ...saved }
    mask = buildMasker({})
    try {
      const reg = await $.tool.register(CHECKLIST_TOOL_SPEC)
      if (reg && reg.tool) toolName = reg.tool
    } catch (err) {
      $.ui.log(`focus-meter: the checklist tool did not register (${err && err.message ? err.message : err})`)
    }
    commandName = (await registerCommandSafely($, 'focus', 'gm-focus', { description: 'Start a focus goal: Claude plans a sized task checklist and the band tracks it', argumentHint: '<what done looks like>' })) || commandName
    listCommandName = (await registerCommandSafely($, 'focuslist', 'gm-focuslist', { description: 'This session\'s checklist and every open session\'s focus goal (/focuslist hide|show|strict on|off|clear)', argumentHint: '[hide|show|strict on|off|clear]', immediate: true })) || listCommandName
    await restoreIfAny($)
    $.clock.every(15000, async () => {
      clockNow = await $.clock.now()
      if (paneOpen) await loadOthers($)
      if (paneOpen || (checklist && (checklist.status === 'running' || isRecentlyFinished(checklist)))) $.ui.invalidate('ui.render')
    })
    return next(e)
  })

  on('command.run', { command: ['focus', 'gm-focus'] }, async ($, e, next) => {
    const args = String(e.args || '').trim()
    const result = await next(e)
    clockNow = await $.clock.now()
    pendingStart = null
    if (!args) return result
    if (isStopWord(args)) {
      await stopChecklist($, 'stopped')
      return result
    }
    await startChecklist($, args)
    const notes = result && Array.isArray(result.context) ? result.context : []
    return { ...(result || {}), context: [...notes, planInstruction(toolName)] }
  })

  on('prompt.submit', async ($, e, next) => {
    const m = String(e.text || '').match(/^\s*\/focus\s+([\s\S]+)$/)
    if (m && !isStopWord(m[1])) pendingStart = { args: m[1].trim(), at: await $.clock.now() }
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    clockNow = await $.clock.now()
    if (pendingStart && (!checklist || checklist.startedAt < pendingStart.at)) {
      const args = pendingStart.args
      await startChecklist($, args)
      try {
        await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: planInstruction(toolName) }] } })
      } catch {
        // the nudge after a few tool calls is the fallback
      }
    }
    pendingStart = null
    if (checklist && checklist.status === 'running') {
      checklist.isActive = true
      checklist.wasInterrupted = false
    }
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    if (e.tool === toolName) return serveChecklistTool($, e)
    if (checklist && checklist.status === 'running' && checklist.kind === 'goal' && !checklist.plannedAt && !e.agentId) {
      if (settings.strictPlanning && WRITE_TOOLS.has(e.tool)) return { deny: strictModeDenial(toolName) }
      if (e.tool !== 'ToolSearch') unplannedToolCalls += 1
      if (unplannedToolCalls >= NUDGE_AFTER_CALLS && !nudgeSent) {
        nudgeSent = true
        try {
          await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: planReminder(toolName) }] } })
        } catch {
          // the band already shows the missing plan
        }
        $.ui.invalidate('ui.render')
      }
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    clockNow = await $.clock.now()
    if (e.agentId) return result
    if (checklist && checklist.status === 'running') {
      checklist.isActive = false
      checklist.lastTurnEndedAt = clockNow
      if (e.isAborted) checklist.wasInterrupted = true
      const p = progressOf(checklist)
      if (e.reason === 'answer' && !e.isAborted && p.taskCount > 0 && p.doneCount === p.taskCount) await finishChecklist($, 'tasks')
      else await persist($)
      $.ui.invalidate('ui.render')
    }
    return result
  })

  on('command.run', { command: ['focuslist', 'gm-focuslist'] }, async ($, e) => {
    clockNow = await $.clock.now()
    const [key, value] = String(e.args || '').trim().toLowerCase().split(/\s+/)
    if (key === 'strict') {
      settings.strictPlanning = value !== 'off'
      await $.store.set('gm-focus-settings', settings)
      $.ui.toast(`Strict planning ${settings.strictPlanning ? 'on: no file edits before the plan' : 'off'}`)
      return {}
    }
    if (key === 'hide' || key === 'show') {
      bandHidden = key === 'hide'
      $.ui.invalidate('ui.render')
      return {}
    }
    if (key === 'clear') {
      await stopChecklist($, 'stopped')
      return {}
    }
    await loadOthers($)
    const surface = await $.session.surface()
    if (!surface) return { text: plainSummary() }
    paneOpen = true
    await $.ui.open({ id: PANE_ID, title: 'Focus Meter', focus: true, closeOnEscape: true })
    return {}
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === PANE_ID) paneOpen = false
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const below = await next(e)
    if (e.props && e.props.hasSurvey) return below
    if (!checklist || bandHidden || !(checklist.status === 'running' || isRecentlyFinished(checklist))) return below
    const el = $.ui.resolve(e)
    const width = Math.max(40, (e.props && e.props.bodyColumns) || 100)
    return el.Box({ flexDirection: 'column', children: below ? [drawBand($, el, width), below] : [drawBand($, el, width)] })
  })

  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const label = footerLabel()
    if (!label) return next(e)
    const modes = Array.isArray(e.props && e.props.modes) ? e.props.modes : []
    return next({ ...e, props: { ...e.props, modes: [...modes, label] } })
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE_ID) return next(e)
    return drawPane($.ui.resolve(e), Math.max(50, (e.props && e.props.bodyColumns) || 100))
  })
}

function footerLabel() {
  if (!checklist) return ''
  const word = checklist.kind === 'plan' ? 'plan' : 'focus'
  if (checklist.status === 'running') {
    if (!checklist.plannedAt) return `◎ ${word} · planning`
    const p = progressOf(checklist)
    const eta = estimatedFinish(checklist, clockNow)
    return `◎ ${word} ${p.percent}%` + (eta ? ` · ~${fmtSpan(eta.msLeft)}` : ` · ${p.doneCount}/${p.taskCount}`)
  }
  if (isRecentlyFinished(checklist)) return checklist.status === 'met' ? `◎ ${word} done ✓` : `◎ ${word} stopped`
  return ''
}

const STATUS_ICON = { done: '✓', active: '▶', pending: '○', dropped: '×' }

function taskRow(el, t) {
  const { Box, Text } = el
  const icon = STATUS_ICON[t.status] || '○'
  const lead = t.status === 'done' ? Text({ color: 'green', children: [icon + ' '] }) : t.status === 'active' ? Text({ color: 'cyan', bold: true, children: [icon + ' '] }) : Text({ dimColor: true, children: [icon + ' '] })
  const body = Text({ bold: t.status === 'active', dimColor: t.status !== 'pending' && t.status !== 'active', wrap: 'truncate-end', children: [`${t.size}  ${mask(t.title)}`] })
  return Box({ flexDirection: 'row', children: [lead, body] })
}

function barRow(el, checklistObj, progress) {
  const { Box, Text } = el
  const w = 30
  const n = Math.round(progress.fraction * w)
  const color = checklistObj.status === 'met' ? 'green' : 'cyan'
  return Box({ flexDirection: 'row', children: [Text({ color, children: ['█'.repeat(n)] }), Text({ dimColor: true, children: ['░'.repeat(w - n)] })] })
}

function drawBand($, el, width) {
  const { Box, Text, Button } = el
  const p = progressOf(checklist)
  const eta = estimatedFinish(checklist, clockNow)
  const headline = checklist.status === 'met' ? `done ✓ in ${fmtSpan((checklist.endedAt || clockNow) - checklist.startedAt)}` : checklist.status !== 'running' ? 'stopped' : !checklist.plannedAt ? 'planning…' : `${p.doneCount} of ${p.taskCount} tasks · ${p.percent}%`
  const open = Button({ key: 'focus-tasks', label: 'checklist', hotkey: 'f', plain: true, onPress: async () => { clockNow = await $.clock.now(); await loadOthers($); paneOpen = true; await $.ui.open({ id: PANE_ID, title: 'Focus Meter', focus: true, closeOnEscape: true }) } })
  const rows = [
    Box({
      flexDirection: 'row',
      justifyContent: 'space-between',
      width: '100%',
      columnGap: 2,
      children: [Text({ bold: true, wrap: 'truncate-end', children: [`◎ ${checklist.kind === 'plan' ? 'Plan' : 'Focus'}: ${mask(checklist.title)}`] }), Box({ flexDirection: 'row', columnGap: 2, children: [Text({ bold: true, color: checklist.status === 'met' ? 'green' : 'cyan', children: [headline] }), open] })],
    }),
  ]
  if (checklist.plannedAt) rows.push(barRow(el, checklist, p))
  const statsParts = []
  if (checklist.status === 'running') {
    statsParts.push(`${fmtSpan(clockNow - checklist.startedAt)} elapsed`)
    if (eta) statsParts.push(`about ${fmtSpan(eta.msLeft)} left (≈${fmtClock(eta.finishesAt)})`)
    else if (checklist.plannedAt && p.doneCount < 2) statsParts.push('ETA after 2 tasks finish')
  }
  if (statsParts.length) rows.push(Text({ dimColor: true, children: [statsParts.join(' · ')] }))
  if (!checklist.plannedAt && checklist.status === 'running') {
    rows.push(Text({ dimColor: true, children: [nudgeSent ? 'No plan yet: reminded Claude to plan.' : "Waiting for Claude's checklist…"] }))
  } else if (checklist.status === 'running') {
    const tasks = checklist.tasks.filter((t) => !t.supersededBy)
    const done = tasks.filter((t) => t.status === 'done').slice(-2)
    const active = tasks.filter((t) => t.status === 'active')
    const todo = tasks.filter((t) => t.status === 'pending').slice(0, active.length ? 2 : 3)
    for (const t of [...done, ...active, ...todo].sort((a, b) => a.id - b.id)) rows.push(taskRow(el, t))
  }
  return Box({ flexDirection: 'column', children: rows })
}

function drawPane(el, width) {
  const { Box, Text } = el
  const rows = []
  if (checklist) {
    const p = progressOf(checklist)
    rows.push(Text({ bold: true, children: [`◎ ${checklist.kind === 'plan' ? 'Plan' : 'Focus'}: ${mask(checklist.title)}`] }))
    rows.push(Text({ color: checklist.status === 'met' ? 'green' : 'cyan', children: [`${p.doneCount}/${p.taskCount} · ${p.percent}%`] }))
    if (checklist.plannedAt) rows.push(barRow(el, checklist, p))
    rows.push(Text({ children: [' '] }))
    const tasks = checklist.tasks.filter((t) => !t.supersededBy)
    if (!tasks.length) rows.push(Text({ dimColor: true, children: ['No checklist yet.'] }))
    for (const t of tasks) rows.push(taskRow(el, t))
  } else {
    rows.push(Text({ dimColor: true, children: [`No focus goal in this session. Type /${commandName} <what done looks like> to start one.`] }))
  }
  const rest = othersCache.filter((c) => c.sessionId !== sessionId)
  rows.push(Text({ children: [' '] }))
  rows.push(Text({ bold: true, children: [`Other sessions (${rest.length})`] }))
  for (const c of rest.slice(0, 15)) {
    const p = progressOf(c)
    rows.push(Text({ dimColor: true, children: [`${truncate(mask(`${c.label || fileLeaf(c.cwd)}: ${c.title}`), 60)} · ${p.percent}%`] }))
  }
  rows.push(Text({ children: [' '] }))
  rows.push(Text({ dimColor: true, children: [`/${listCommandName} hide|show · /${listCommandName} strict ${settings.strictPlanning ? 'off' : 'on'} · /${listCommandName} clear`] }))
  return Box({ flexDirection: 'column', children: rows })
}

function plainSummary() {
  if (!checklist) return 'No focus goal in this session.'
  const p = progressOf(checklist)
  return [`${checklist.kind === 'plan' ? 'Plan' : 'Focus'}: ${mask(checklist.title)}`, `${p.doneCount}/${p.taskCount} · ${progressBar(p.fraction, 30)}`].join('\n')
}
