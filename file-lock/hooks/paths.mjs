// Growmidas Mods — File Lock's path helpers. Pure functions, no host calls.

// Normalizes a path to one spelling so two sessions' edits can be compared:
// forward slashes, no "." or "..", lowercase drive letter on Windows (C:\X
// and c:/x name the same file there).
export function canonicalPath(raw, cwd) {
  let s = String(raw || '').trim().replace(/\\/g, '/')
  if (!s) return ''
  if (/^\/[a-zA-Z]\//.test(s)) s = s[1] + ':' + s.slice(2) // Git Bash style /c/Users
  const isAbsolute = /^[A-Za-z]:\//.test(s) || s.startsWith('/')
  if (!isAbsolute && cwd) s = String(cwd).replace(/\\/g, '/').replace(/\/+$/, '') + '/' + s
  const stack = []
  for (const part of s.split('/')) {
    if (part === '.' || (part === '' && stack.length)) continue
    if (part === '..') {
      if (stack.length > 1) stack.pop()
      continue
    }
    stack.push(part)
  }
  const joined = stack.join('/')
  return /^[A-Za-z]:/.test(joined) ? joined.toLowerCase() : joined
}

export function sessionDisplayName(ledger) {
  const name = String(ledger?.title || '').trim()
  if (name) return name
  const parts = String(ledger?.cwd || '').split(/[\\/]+/).filter(Boolean)
  return parts[parts.length - 1] || 'a session'
}
