// Privacy Shield (Growmidas Mods)
//
// Run /shield before you start recording your screen. While it's on, in every
// Claude Code session on this machine: keys, .env values, emails, names,
// phone numbers, addresses, ID numbers, money and business figures are masked
// wherever the transcript draws text; results from mail/chat/task/calendar/
// finance tools draw as hidden; and Claude is told not to open a set of
// sensitive paths or call finance tools until /shield off.

import { buildMasker, maskTree, hideOpaque, matchesClosedPath, secretsFromDotenv } from './redact.mjs'

const FLAG_PATH = '/.claude/mods-data/privacy-shield.json'
const CONFIG_PATH = '/.claude/mods-data/privacy-shield/config.json'

const CONFIG_TEMPLATE = {
  keepThesePeople: ['Your Name'],
  hideThesePeople: ['A Teammate', 'A Client'],
  extraClosedPaths: ['clients/', 'finance/', 'my-private-notes.md'],
  extraBusinessTools: [],
  extraClosedTools: [],
}

const BUSINESS_TOOL_PATTERN = /(?:^|__|_)(?:clickup|slack|gmail|outlook|notion|asana|linear|jira|hubspot|salesforce|stripe|calendar|gcal|google_drive|drive|sheets)|search_threads|get_thread|get_message|list_drafts|read_file_content|download_file_content|profit_loss|cash_flow|balance_sheet|payroll/i
const FINANCE_TOOL_PATTERN = /__(?:qbo_|quickbooks|profit_loss|cash_flow|balance_sheet|company_info)/i

const SHIELD_SVG_RED = '#e5484d'
const SHIELD_INDICATOR_SVG =
  `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="18" viewBox="0 0 64 18">` +
  `<circle cx="8" cy="9" r="5" fill="${SHIELD_SVG_RED}"><animate attributeName="opacity" values="1;0.35;1" dur="1.6s" repeatCount="indefinite"/></circle>` +
  `<text x="19" y="13.2" font-family="-apple-system,'Segoe UI',system-ui,sans-serif" font-size="12" font-weight="700" letter-spacing="0.6" fill="${SHIELD_SVG_RED}">SHIELD</text>` +
  `</svg>`

let homeDir = ''
let cwd = ''
let commandName = 'shield'
let flag = { on: false, strict: false }
let dotenvSecrets = []
let config = { keepThesePeople: [], hideThesePeople: [], extraClosedPaths: [], extraBusinessTools: [], extraClosedTools: [] }
let mask = (s) => s
let notedThisPrompt = false
let blockedCount = 0
const businessResultIds = new Set()

function listOfStrings(v) {
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()).slice(0, 500) : []
}

function promptNoteOn() {
  const exceptions = config.keepThesePeople.length ? ` (other than ${config.keepThesePeople.join(', ')})` : ''
  return (
    `Privacy Shield is on: this screen is being recorded. In replies and tool calls, leave out people's names${exceptions}, emails, phone numbers, addresses, account numbers, and dollar amounts, revenue, pricing, or compensation figures. ` +
    `Use placeholders like [name] or [amount] instead, and keep summaries high level. Private files and finance tools stay closed until /${commandName} off.`
  )
}
const PROMPT_NOTE_OFF = 'Privacy Shield is off now. Its earlier note no longer applies.'

function rebuildMasker() {
  mask = flag.on ? buildMasker({ strict: flag.strict, extraSecrets: dotenvSecrets, hideThesePeople: config.hideThesePeople, keepThesePeople: config.keepThesePeople }) : (s) => s
}

function parentDirectories(path, levels) {
  const parts = String(path || '').replace(/\\/g, '/').split('/')
  const out = []
  for (let i = parts.length; i > 0 && out.length <= levels; i--) out.push(parts.slice(0, i).join('/'))
  return out.filter(Boolean)
}

async function collectDotenvSecrets($) {
  const found = []
  for (const dir of parentDirectories(cwd, 3)) {
    for (const name of ['.env', '.env.local']) {
      try {
        const path = dir + '/' + name
        if (await $.fs.exists(path)) found.push(...secretsFromDotenv(await $.fs.read(path)))
      } catch {
        // unreadable: the generic secret patterns still apply
      }
    }
  }
  dotenvSecrets = [...new Set(found)].sort((a, b) => b.length - a.length)
}

async function loadConfig($) {
  try {
    const path = homeDir + CONFIG_PATH
    if (!(await $.fs.exists(path))) return
    const raw = JSON.parse(await $.fs.read(path))
    config = {
      keepThesePeople: listOfStrings(raw.keepThesePeople),
      hideThesePeople: listOfStrings(raw.hideThesePeople),
      extraClosedPaths: listOfStrings(raw.extraClosedPaths),
      extraBusinessTools: listOfStrings(raw.extraBusinessTools),
      extraClosedTools: listOfStrings(raw.extraClosedTools),
    }
  } catch {
    // a broken config file: the built-in rules still apply
  }
}

async function readFlagFile($) {
  try {
    const path = homeDir + FLAG_PATH
    if (!(await $.fs.exists(path))) return { on: false, strict: false }
    const saved = JSON.parse(await $.fs.read(path))
    return { on: !!saved.on, strict: !!saved.strict }
  } catch {
    return { on: false, strict: false }
  }
}

async function syncFlag($) {
  const latest = await readFlagFile($)
  if (latest.on === flag.on && latest.strict === flag.strict) return
  flag = latest
  if (flag.on) await collectDotenvSecrets($)
  else dotenvSecrets = []
  rebuildMasker()
  $.ui.invalidate('ui.render')
}

async function setFlag($, on, strict) {
  flag = { on, strict: on && strict }
  await $.fs.write(homeDir + FLAG_PATH, JSON.stringify(flag))
  if (on) await collectDotenvSecrets($)
  else {
    dotenvSecrets = []
    businessResultIds.clear()
  }
  rebuildMasker()
  $.ui.invalidate('ui.render')
}

async function configText($) {
  const path = homeDir + CONFIG_PATH
  let created = false
  try {
    if (!(await $.fs.exists(path))) {
      await $.fs.write(path, JSON.stringify(CONFIG_TEMPLATE, null, 2) + '\n')
      created = true
    }
  } catch {
    return `Could not write ${path}. Create it by hand with this shape:\n${JSON.stringify(CONFIG_TEMPLATE, null, 2)}`
  }
  await loadConfig($)
  rebuildMasker()
  return [
    `${created ? 'Created' : 'Loaded'} config: ${path}`,
    created ? 'Replace the example values with your own, save, then run /shield again.' : `${config.keepThesePeople.length} kept name(s), ${config.hideThesePeople.length} hidden name(s), ${config.extraClosedPaths.length} closed path(s).`,
    'keepThesePeople: your own name, shown even while recording.',
    'hideThesePeople: people always masked. Names found in emails are picked up automatically too.',
    'extraClosedPaths: folders/files Claude may not open while recording.',
    'extraBusinessTools / extraClosedTools: extend the built-in lists.',
  ].join('\n')
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    homeDir = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) || ''
    cwd = await $.session.cwd()
    for (const name of ['shield', 'gm-shield']) {
      try {
        await $.command.register({ name, description: 'Privacy Shield: mask secrets, personal details and figures on screen; close sensitive files (/shield strict, /shield off, /shield config)', argumentHint: '[strict|off|config]', immediate: true })
        commandName = name
        break
      } catch {
        // taken, try the next name
      }
    }
    await loadConfig($)
    await syncFlag($)
    $.clock.every(3000, () => syncFlag($).catch(() => {}))
    return next(e)
  })

  on('command.run', { command: ['shield', 'gm-shield'] }, async ($, e) => {
    const arg = String(e.args || '').trim().toLowerCase()
    if (arg === 'config') return { text: await configText($) }
    if (arg === 'off' || (arg === '' && flag.on)) {
      await setFlag($, false, false)
      $.ui.toast('Privacy Shield off.' + (blockedCount ? ` It kept ${blockedCount} closed file access${blockedCount === 1 ? '' : 'es'} blocked.` : ''))
      blockedCount = 0
      return {}
    }
    const strict = arg === 'strict'
    await setFlag($, true, strict)
    $.ui.toast(`Privacy Shield on${strict ? ' (strict)' : ''}.`, { timeoutMs: 3000 })
    return {}
  })

  on('prompt.submit', async ($, e, next) => {
    const note = flag.on ? promptNoteOn() : notedThisPrompt ? PROMPT_NOTE_OFF : null
    if (!note) return next(e)
    notedThisPrompt = flag.on
    return next({ ...e, context: [...(e.context ?? []), note] })
  })

  on('tool.call', async ($, e, next) => {
    if (!flag.on) return next(e)
    const isFinanceCall = FINANCE_TOOL_PATTERN.test(String(e.tool || '')) || config.extraClosedTools.some((n) => String(e.tool || '').toLowerCase().includes(n.toLowerCase()))
    const targets = ['file_path', 'path', 'notebook_path', 'url'].map((k) => e[k]).filter((v) => typeof v === 'string')
    const closedHit = isFinanceCall ? 'finance tools' : matchesClosedPath(targets.join('\n'), config.extraClosedPaths)
    if (!closedHit) {
      const looksBusiness = BUSINESS_TOOL_PATTERN.test(String(e.tool || '')) || config.extraBusinessTools.some((n) => String(e.tool || '').toLowerCase().includes(n.toLowerCase()))
      if (looksBusiness) businessResultIds.add(e.tool_use_id)
      return next(e)
    }
    blockedCount += 1
    return { deny: `Privacy Shield is on, so "${closedHit}" stays closed while the screen is being recorded. Continue without it, or ask the user to run /${commandName} off first.` }
  })

  on('ui.render', { component: ['UserMessage', 'AssistantMessage', 'CommandOutput'] }, async ($, e, next) => {
    if (!flag.on || typeof e.props.text !== 'string') return next(e)
    return next({ ...e, props: { ...e.props, text: mask(e.props.text) } })
  })

  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    if (!flag.on) return next(e)
    const isBusiness = BUSINESS_TOOL_PATTERN.test(String(e.props.tool || '')) || businessResultIds.has(e.props.tool_use_id)
    if (isBusiness) businessResultIds.add(e.props.tool_use_id)
    const props = { ...e.props, input: maskTree(e.props.input, mask) }
    if (e.props.output !== undefined) props.output = maskTree(e.props.output, isBusiness ? hideOpaque : mask)
    return next({ ...e, props })
  })

  on('ui.render', { component: 'ToolResult' }, async ($, e, next) => {
    if (!flag.on) return next(e)
    const isBusiness = BUSINESS_TOOL_PATTERN.test(String(e.props.tool || '')) || businessResultIds.has(e.props.tool_use_id)
    return next({ ...e, props: { ...e.props, output: maskTree(e.props.output, isBusiness ? hideOpaque : mask) } })
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const below = await next(e)
    if (e.props && e.props.hasSurvey) return below
    if (!flag.on) return below
    const el = $.ui.resolve(e)
    const line = e.surface === 'terminal' || !el.Svg
      ? el.Text({ color: 'red', bold: true, children: ['● SHIELD'] })
      : el.Svg({ source: SHIELD_INDICATOR_SVG, alt: 'Privacy Shield on', width: 64, height: 18 })
    return el.Box({ flexDirection: 'column', children: below ? [line, below] : [line] })
  })

  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    if (!flag.on) return next(e)
    const modes = Array.isArray(e.props && e.props.modes) ? e.props.modes : []
    return next({ ...e, props: { ...e.props, modes: ['● SHIELD', ...modes] } })
  })
}
