// Growmidas Mods — small display helpers shared by every mod in this repo.
// Each mod keeps its own copy so it loads standalone; edit per mod if you fork one.

export function fmtTokens(n) {
  const v = Number(n) || 0
  if (v >= 1_000_000) return (v / 1_000_000).toFixed(v >= 10_000_000 ? 0 : 1) + 'M'
  if (v >= 1_000) return (v / 1_000).toFixed(v >= 100_000 ? 0 : 1) + 'k'
  return String(Math.round(v))
}

export function fmtMoney(n) {
  const v = Number(n) || 0
  if (v === 0) return '$0'
  if (v < 0.01) return '<$0.01'
  if (v < 10) return '$' + v.toFixed(2)
  return '$' + Math.round(v)
}

export function fmtSpan(ms) {
  const totalMin = Math.round((Number(ms) || 0) / 60000)
  if (totalMin <= 60) return totalMin + 'm'
  const h = Math.floor(totalMin / 60)
  const m = totalMin % 60
  return h + 'h' + String(m).padStart(2, '0') + 'm'
}

export function fmtClock(epochMs) {
  const d = new Date(epochMs)
  let h = d.getHours()
  const suffix = h >= 12 ? 'pm' : 'am'
  h = h % 12 || 12
  return `${h}:${String(d.getMinutes()).padStart(2, '0')}${suffix}`
}

export function truncate(text, maxLen) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > maxLen ? flat.slice(0, Math.max(0, maxLen - 1)) + '…' : flat
}

export function padEnd(text, width) {
  const s = String(text ?? '')
  return s.length >= width ? s.slice(0, width) : s + ' '.repeat(width - s.length)
}

export function fileLeaf(path) {
  const segments = String(path || '').split(/[\\/]+/).filter(Boolean)
  return segments[segments.length - 1] || String(path || '')
}

export function progressBar(fraction, width = 20) {
  const f = Math.max(0, Math.min(1, Number(fraction) || 0))
  const filled = Math.round(f * width)
  return '█'.repeat(filled) + '░'.repeat(width - filled)
}
