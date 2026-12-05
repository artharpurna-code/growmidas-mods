// Growmidas Mods — per-million-token price table and the cost math built on it.
// Prices are list prices for the Claude API, checked 2026-11; a subscription
// plan meters the same tokens against its usage window rather than billing them.

const PRICE_TABLE = [
  { match: 'fable-5-1', input: 10, output: 50, cacheRead: 0.25 },
  { match: 'mythos-5-1', input: 10, output: 50, cacheRead: 0.25 },
  { match: 'fable-5', input: 10, output: 50, cacheRead: 1.0 },
  { match: 'opus-5-5', input: 4, output: 20, cacheRead: 0.2 },
  { match: 'opus-5', input: 5, output: 25, cacheRead: 0.5 },
  { match: 'opus-4-8', input: 5, output: 25, cacheRead: 0.5 },
  { match: 'opus-4-7', input: 5, output: 25, cacheRead: 0.5 },
  { match: 'opus-4-6', input: 5, output: 25, cacheRead: 0.5 },
  { match: 'sonnet-5-5', input: 2, output: 10, cacheRead: 0.2 },
  { match: 'sonnet-5', input: 2, output: 10, cacheRead: 0.2 },
  { match: 'sonnet-4-6', input: 3, output: 15, cacheRead: 0.3 },
  { match: 'haiku-4-5', input: 1, output: 5, cacheRead: 0.1 },
]

const FALLBACK_BY_FAMILY = {
  fable: 'fable-5-1',
  mythos: 'mythos-5-1',
  opus: 'opus-5-5',
  sonnet: 'sonnet-5-5',
  haiku: 'haiku-4-5',
}

function slug(model) {
  return String(model || '')
    .toLowerCase()
    .replace(/^claude-/, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/-\d{8}$/, '')
    .trim()
}

export function rateCard(model) {
  const id = slug(model)
  // Longer entries first in the table so "opus-5-5" isn't matched by "opus-5".
  const hit = PRICE_TABLE.find((row) => id === row.match || id.startsWith(row.match + '-') || id.startsWith(row.match))
  if (hit) return hit
  for (const [family, canonical] of Object.entries(FALLBACK_BY_FAMILY)) {
    if (id.includes(family)) return PRICE_TABLE.find((row) => row.match === canonical)
  }
  return { match: 'opus-5-5', input: 4, output: 20, cacheRead: 0.2 }
}

// A cache write costs more than a plain input token: 1.25x on the 5-minute
// window, 2x on the 1-hour window.
export function writeMultiplier(windowMinutes) {
  return windowMinutes >= 60 ? 2 : 1.25
}

export function writeRate(model, windowMinutes) {
  return rateCard(model).input * writeMultiplier(windowMinutes)
}

// usage shape: { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens }
export function estimateRequestCost(usage, model, windowMinutes = 60) {
  if (!usage) return 0
  const card = rateCard(model || usage.model)
  const write = writeRate(model || usage.model, windowMinutes)
  const dollars =
    (usage.input_tokens || 0) * card.input +
    (usage.cache_read_input_tokens || 0) * card.cacheRead +
    (usage.cache_creation_input_tokens || 0) * write +
    (usage.output_tokens || 0) * card.output
  return dollars / 1_000_000
}

export function estimateColdRewrite(tokenCount, model, windowMinutes = 60) {
  return ((tokenCount || 0) * writeRate(model, windowMinutes)) / 1_000_000
}

export function totalInputTokens(usage) {
  if (!usage) return 0
  return (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0)
}

export function cacheHitRatio(usage) {
  const total = totalInputTokens(usage)
  return total > 0 ? (usage.cache_read_input_tokens || 0) / total : 0
}
