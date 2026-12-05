// Growmidas Mods — Focus Meter's checklist model. Pure data functions, no
// host calls, kept separate from index.mjs so the math can be unit tested.

export const SIZE_WEIGHT = Object.freeze({ S: 1, M: 2, L: 3 })
const STOP_WORDS = new Set(['clear', 'stop', 'off', 'cancel', 'end', 'none', 'reset'])

function squash(text, max) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat
}

export function isStopWord(text) {
  return STOP_WORDS.has(String(text || '').trim().toLowerCase())
}

export function titleFrom(condition) {
  const firstNonEmptyLine = String(condition || '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0)
  return squash(firstNonEmptyLine || 'Goal', 160)
}

export function newChecklist({ sessionId, condition, now, cwd, kind = 'goal' }) {
  return {
    sessionId,
    kind,
    title: titleFrom(condition),
    brief: squash(condition, 2000),
    cwd: cwd || '',
    startedAt: now,
    plannedAt: 0,
    endedAt: 0,
    status: 'running',
    isActive: true,
    lastTurnEndedAt: 0,
    wasInterrupted: false,
    tasks: [],
    nextTaskId: 1,
    firstPlanSize: 0,
    lastCheck: null,
    checkCount: 0,
    updatedAt: now,
  }
}

function normalizedSize(value) {
  const letter = String(value || 'M').trim().charAt(0).toUpperCase()
  return letter in SIZE_WEIGHT ? letter : 'M'
}

export function weightOf(task) {
  return SIZE_WEIGHT[task.size] ?? SIZE_WEIGHT.M
}

export function liveTasks(checklist) {
  return checklist.tasks.filter((t) => t.status !== 'dropped' && !t.supersededBy)
}

export function progressOf(checklist) {
  const tasks = liveTasks(checklist)
  let total = 0
  let doneWeight = 0
  let doneCount = 0
  for (const t of tasks) {
    const w = weightOf(t)
    total += w
    if (t.status === 'done') {
      doneWeight += w
      doneCount += 1
    }
  }
  return {
    total,
    doneWeight,
    doneCount,
    taskCount: tasks.length,
    active: tasks.filter((t) => t.status === 'active'),
    percent: total ? Math.round((100 * doneWeight) / total) : 0,
    fraction: total ? doneWeight / total : 0,
  }
}

// Linear-pace projection: (time spent) / (weighted work finished) gives a
// per-unit rate, multiplied by the weighted work still open. Needs at least
// two finished tasks to be worth showing.
export function estimatedFinish(checklist, now) {
  const p = progressOf(checklist)
  if (checklist.status !== 'running') return null
  if (p.doneCount < 2 || p.doneWeight <= 0 || p.doneWeight >= p.total) return null
  const clockStartedAt = checklist.plannedAt || checklist.startedAt
  const ratePerUnit = Math.max(0, now - clockStartedAt) / p.doneWeight
  const msLeft = Math.round(ratePerUnit * (p.total - p.doneWeight))
  return { msLeft, finishesAt: now + msLeft }
}

function stripListMarker(text) {
  return text.replace(/^[\s\-*•]*(?:\d+[.)])?\s*/, '')
}

export function normalizeTaskList(rawInput) {
  let list = rawInput
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list)
    } catch {
      list = list.split('\n')
    }
  }
  if (!Array.isArray(list)) return []
  const normalized = []
  for (const entry of list) {
    if (normalized.length >= 60) break
    if (typeof entry === 'string') {
      const title = squash(stripListMarker(entry), 140)
      if (title) normalized.push({ title, size: 'M' })
      continue
    }
    if (!entry || typeof entry !== 'object') continue
    const rawTitle = entry.title ?? entry.name ?? entry.task ?? entry.description
    const title = squash(rawTitle, 140)
    if (title) normalized.push({ title, size: normalizedSize(entry.size) })
  }
  return normalized
}

function parseIdList(input) {
  const raw = Array.isArray(input.ids) ? input.ids : input.id !== undefined ? [input.id] : []
  const ids = []
  for (const v of raw) {
    const n = Number(String(v).replace(/^#/, ''))
    if (Number.isInteger(n) && n > 0) ids.push(n)
  }
  return ids
}

function pushTasks(checklist, items, now, origin) {
  for (const item of items) {
    checklist.tasks.push({
      id: checklist.nextTaskId++,
      title: item.title,
      size: item.size,
      status: 'pending',
      assignedTo: '',
      addedAt: now,
      startedAt: 0,
      doneAt: 0,
      origin,
      note: '',
    })
  }
}

const STATUS_WORD = { pending: 'todo', active: 'running', done: 'done', dropped: 'dropped' }

export function renderChecklistText(checklist) {
  const p = progressOf(checklist)
  const lines = [`Checklist: ${p.doneCount}/${p.taskCount} tasks done (${p.percent}% of the weighted work).`]
  for (const t of checklist.tasks) {
    if (t.supersededBy) continue
    const assignee = t.status === 'active' && t.assignedTo ? ` — ${t.assignedTo}` : ''
    lines.push(`#${t.id} [${STATUS_WORD[t.status] || t.status}] ${t.title} (${t.size})${assignee}`)
  }
  return lines.join('\n')
}

const KNOWN_ACTIONS = new Set(['plan', 'add', 'start', 'done', 'drop', 'show'])

export function applyChecklistAction(checklist, input, { now, assignedTo = '' } = {}) {
  const action = String(input.action || 'show').toLowerCase()
  if (!KNOWN_ACTIONS.has(action)) {
    return { ok: false, text: `Focus Meter: unrecognized action "${action}". Use plan, add, start, done, drop, or show.\n${renderChecklistText(checklist)}` }
  }

  if (action === 'plan' || action === 'add') {
    const items = normalizeTaskList(input.tasks)
    if (!items.length) {
      return { ok: false, text: `Focus Meter: "${action}" needs at least one task, shaped { "title": "...", "size": "S" | "M" | "L" }.\n${renderChecklistText(checklist)}` }
    }
    const replacingFirstPlan = action === 'plan' && checklist.plannedAt
    if (replacingFirstPlan) {
      for (const t of checklist.tasks) if (t.status === 'pending') t.supersededBy = true
    }
    const isFirstPlan = !checklist.plannedAt
    pushTasks(checklist, items, now, isFirstPlan ? 'plan' : 'later')
    if (isFirstPlan) {
      checklist.plannedAt = now
      checklist.firstPlanSize = items.length
    }
  } else if (action === 'start' || action === 'done' || action === 'drop') {
    const ids = parseIdList(input)
    if (!ids.length) return { ok: false, text: `Focus Meter: "${action}" needs the task id.\n${renderChecklistText(checklist)}` }
    const found = ids.map((id) => checklist.tasks.find((t) => t.id === id && !t.supersededBy))
    const missingIds = ids.filter((id, i) => !found[i])
    if (missingIds.length) return { ok: false, text: `Focus Meter: no task #${missingIds.join(', #')}.\n${renderChecklistText(checklist)}` }
    for (const task of found) {
      if (action === 'start') {
        task.status = 'active'
        task.startedAt ||= now
        if (assignedTo) task.assignedTo = squash(assignedTo, 32)
      } else if (action === 'done') {
        task.status = 'done'
        task.startedAt ||= now
        task.doneAt = now
        if (input.note) task.note = squash(input.note, 140)
      } else {
        task.status = 'dropped'
        task.doneAt = now
        task.note = squash(input.note, 140) || 'dropped'
      }
    }
  }
  checklist.updatedAt = now
  return { ok: true, text: renderChecklistText(checklist) }
}

export const CHECKLIST_TOOL_SPEC = {
  name: 'checklist',
  description:
    "Focus Meter's checklist: what the user's progress bar is drawn from. " +
    'Before doing the work, call with action "plan" and the full list of tasks (each { "title", "size": "S"|"M"|"L" }), in the order you intend to do them. ' +
    'Mark a task "start" when you begin it and "done" once it is finished; "add" more tasks if you discover extra work; "drop" a task that turns out unnecessary.',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['plan', 'add', 'start', 'done', 'drop', 'show'] },
      tasks: {
        type: 'array',
        items: {
          type: 'object',
          properties: { title: { type: 'string' }, size: { type: 'string', enum: ['S', 'M', 'L'] } },
          required: ['title'],
        },
      },
      id: { type: 'number' },
      ids: { type: 'array', items: { type: 'number' } },
      assignedTo: { type: 'string' },
      note: { type: 'string' },
    },
    required: ['action'],
  },
}

export function planInstruction(toolName) {
  return `Focus Meter is tracking this goal, drawing a progress bar from your checklist. Call ${toolName} with action "plan" and every task you expect to need, each sized S/M/L, before you start. Update it with "start" and "done" as you go, and "add" anything you discover along the way.`
}

export function planReminder(toolName) {
  return `Focus Meter reminder: there is still no checklist for this goal, so the progress bar is empty. Call ${toolName} with action "plan" now.`
}

export function strictModeDenial(toolName) {
  return `Focus Meter (strict mode) is blocking file edits until a plan exists. Call ${toolName} with action "plan" first, then retry.`
}
