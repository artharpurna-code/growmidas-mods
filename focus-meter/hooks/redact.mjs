// Growmidas Mods — on-screen masking for secrets, people, and money figures.
// Pure functions, no mod-host calls, so any mod that draws text can import this
// file on its own.

const DOT_BLOCK = '•••'
const WIDE_BLOCK = '••••••••'

// Provider key/token prefixes, checked as a single alternation.
const CREDENTIAL_RULES = [
  /\bsk-ant-[\w-]{16,}/g,
  /\bsk-(?:proj|live|test|svcacct)-[\w-]{16,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[\w-]{10,}/g,
  /\bAIza[\w-]{30,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g, // a JWT
  /\b(?:hf|r8|pk_live|sk_live|rk_live|whsec|pat)_[A-Za-z0-9]{16,}/g,
  /\bBearer\s+[\w.~+/-]{16,}=*/gi,
]

// name = value, where the name reads like a secret's label
const LABELLED_SECRET = /\b([\w.-]*(?:API[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE[_-]?KEY|ACCESS[_-]?KEY|CLIENT[_-]?SECRET|AUTH)[\w.-]*)(\s*[:=]\s*["']?)([^\s"'`,;{}]{6,})/gi

const EMAIL_PATTERN = /[\w.+-]+@[\w-]+\.[A-Za-z]{2,}/g
const PHONE_US = /(?<![\w.])(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?![\w.])/g
const PHONE_INTL = /(?<![\w.+])\+[1-9]\d{0,3}(?:[ .-]?\d{2,4}){2,5}(?![\w.])/g
const SSN_PATTERN = /(?<![\w-])\d{3}-\d{2}-\d{4}(?![\w-])/g
const CARD_CANDIDATE = /(?<![\w-])\d(?:[ -]?\d){12,18}(?![\w-])/g
const IBAN_PATTERN = /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){3,7}\b/g
const STREET_PATTERN = /\b\d{1,6}\s+(?:[A-Z][\p{L}'.-]*\s+){1,3}(?:Street|St|Avenue|Ave|Road|Rd|Lane|Ln|Drive|Dr|Boulevard|Blvd|Way|Court|Ct|Place|Pl)\b\.?/gu
const DOB_PATTERN = /\b((?:DOB|date of birth|birthday|born(?: on)?)\s*[:-]?\s*)([A-Za-z0-9 ,/.-]{4,20}\d)/gi
const IP_PATTERN = /(?<![\w.])((?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3})(?![\w.])/g
const MONEY_PATTERN = /[$€£¥]\s?\d[\d,]*(?:\.\d+)?(?:\s?[kKmMbB]\b)?/g
const BUSINESS_WORD = /\b(revenue|mrr|arr|profit|margin|ebitda|income|salary|payroll|bonus|equity|valuation|runway|budget|forecast|invoice|commission|royalty)\w*\b/gi
const BARE_FIGURE = /(?<![\w.])\d[\d,]*(?:\.\d+)?(?:%|[kKmMbB])?/g

function luhnOk(digitsOnly) {
  let sum = 0
  for (let i = 0; i < digitsOnly.length; i++) {
    let d = Number(digitsOnly[digitsOnly.length - 1 - i])
    if (i % 2 === 1) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
  }
  return sum % 10 === 0
}

function isPrivateIp(ip) {
  const [a, b] = ip.split('.').map(Number)
  if (a === 10 || a === 127 || a === 0) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 169 && b === 254) return true
  return false
}

function escapeForRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Reads a .env-style file's text and returns the long, non-placeholder values
// that look like real secrets, so the mask can also hide them wherever they
// show up elsewhere (shell output, a pasted config, ...).
export function secretsFromDotenv(text) {
  const out = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?\w+\s*=\s*(.*)\s*$/)
    if (!m) continue
    let value = m[1].trim()
    if (/^['"].*['"]$/.test(value)) value = value.slice(1, -1)
    if (value.length < 8) continue
    if (/^(true|false|null|none)$/i.test(value)) continue
    if (/^\d+(\.\d+)?$/.test(value)) continue
    if (/your[-_]?(key|token|secret)|placeholder|^<.*>$/i.test(value)) continue
    out.push(value)
  }
  return [...new Set(out)].sort((a, b) => b.length - a.length)
}

function maskNearBusinessWords(text, hideEverything) {
  if (hideEverything) text = text.replace(/\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b|\b\d+(?:\.\d+)?%/g, DOT_BLOCK)
  const spans = []
  for (const m of text.matchAll(BUSINESS_WORD)) {
    let start = Math.max(0, m.index - 25)
    let end = Math.min(text.length, m.index + m[0].length + 40)
    const sentenceBreak = text.slice(start, m.index).lastIndexOf('\n')
    if (sentenceBreak >= 0) start += sentenceBreak + 1
    const closeBreak = text.slice(end - 40, end).search(/[.\n]/)
    if (closeBreak >= 0) end = end - 40 + closeBreak
    spans.push([start, end])
  }
  if (!spans.length) return text
  return text.replace(BARE_FIGURE, (figure, offset) => {
    if (/^(19|20)\d\d$/.test(figure)) return figure
    return spans.some(([s, e]) => offset >= s && offset < e) ? DOT_BLOCK : figure
  })
}

/**
 * Builds a mask(text) function.
 * opts.strict  — also hide every large number/percentage, not just ones near business words
 * opts.extraSecrets — known secret values (e.g. from .env) to hide wherever seen
 * opts.hideThesePeople — names to always mask
 * opts.keepThesePeople — names that should stay visible even though they match
 */
export function buildMasker({ strict = false, extraSecrets = [], hideThesePeople = [], keepThesePeople = [] } = {}) {
  const keep = new Set()
  for (const name of keepThesePeople) {
    const n = String(name || '').trim()
    if (!n) continue
    keep.add(n)
    keep.add(n.toLowerCase())
    for (const part of n.split(/\s+/)) if (part) keep.add(part)
  }
  const watchedNames = new Set()
  for (const name of hideThesePeople) {
    const n = String(name || '').trim()
    if (n && !keep.has(n)) watchedNames.add(n)
  }
  let namePattern = null
  const refreshNamePattern = () => {
    if (!watchedNames.size) return null
    const parts = [...watchedNames].sort((a, b) => b.length - a.length).map(escapeForRegex)
    return new RegExp(`\\b(?:${parts.join('|')})\\b`, 'g')
  }
  namePattern = refreshNamePattern()

  const secretValuePattern = extraSecrets.length ? new RegExp(extraSecrets.map(escapeForRegex).join('|'), 'g') : null

  return function mask(input) {
    if (typeof input !== 'string' || !input) return input
    let text = input

    if (secretValuePattern) text = text.replace(secretValuePattern, WIDE_BLOCK)
    for (const pattern of CREDENTIAL_RULES) text = text.replace(pattern, WIDE_BLOCK)
    text = text.replace(LABELLED_SECRET, (_, label, sep) => label + sep + WIDE_BLOCK)

    text = text.replace(EMAIL_PATTERN, '••@•••')
    if (namePattern) text = text.replace(namePattern, DOT_BLOCK)

    text = text.replace(CARD_CANDIDATE, (candidate) => {
      const digits = candidate.replace(/\D/g, '')
      return digits.length >= 13 && digits.length <= 19 && luhnOk(digits) ? '•••• •••• •••• ••••' : candidate
    })
    text = text.replace(SSN_PATTERN, '•••-••-••••')
    text = text.replace(IBAN_PATTERN, WIDE_BLOCK)
    text = text.replace(STREET_PATTERN, DOT_BLOCK)
    text = text.replace(DOB_PATTERN, (_, label) => label + DOT_BLOCK)
    text = text.replace(PHONE_US, '•••-•••-••••')
    text = text.replace(PHONE_INTL, '+•• •••')
    text = text.replace(IP_PATTERN, (ip) => (isPrivateIp(ip) ? ip : '•••.•••.•••.•••'))

    text = text.replace(MONEY_PATTERN, '$' + DOT_BLOCK.slice(0, 3))
    text = maskNearBusinessWords(text, strict)
    return text
  }
}

// Masks every string value inside a plain object/array tree, preserving shape.
export function maskTree(value, mask, depth = 0) {
  if (depth > 12) return value
  if (typeof value === 'string') return mask(value)
  if (Array.isArray(value)) return value.map((v) => maskTree(v, mask, depth + 1))
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = maskTree(v, mask, depth + 1)
    return out
  }
  return value
}

export function hideOpaque(value) {
  if (typeof value !== 'string' || !value) return value
  return value.length > 24 || /\s/.test(value) ? '••• hidden while recording' : value
}

const DEFAULT_CLOSED_PATHS = [
  /(^|[\\/])\.env(\.\w+)?$/i,
  /\.credentials\.json$/i,
  /[\\/]\.claude\.json$/i,
  /(^|[\\/])\.(ssh|aws|gnupg)([\\/]|$)/i,
  /\bid_(rsa|ed25519|ecdsa)\b/i,
  /(^|[\\/])\.(netrc|npmrc|pypirc)$/i,
  /\.(pem|p12|pfx)$/i,
  /[\\/_-](payroll|invoices?|contracts?|financials?|budgets?|forecasts?|cap[-_]?table|term[-_]?sheets?)([\\/.]|$)/i,
]

export function matchesClosedPath(candidate, extraNeedles = []) {
  const text = String(candidate || '')
  for (const pattern of DEFAULT_CLOSED_PATHS) {
    const hit = text.match(pattern)
    if (hit) return hit[0]
  }
  const flat = text.replace(/\\/g, '/').toLowerCase()
  for (const needle of extraNeedles) {
    const n = String(needle || '').replace(/\\/g, '/').toLowerCase().trim()
    if (n && flat.includes(n)) return needle
  }
  return null
}
