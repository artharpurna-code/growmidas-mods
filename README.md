# Growmidas Mods

Four mods for Claude Code, written by Growmidas Labs. A mod is a plugin that runs inside Claude Code: it can draw on screen (a line above the prompt, a footer label, a side pane), add slash commands, and step in before Claude runs a tool.

| Mod | Commands | What it does |
|---|---|---|
| [Cache Tracker](#cache-tracker) | `/warmth`, `/warmkeep`, `/sessions`, `/handoff` | Shows whether this session's prompt cache is warm or cold and what a cold rewrite would cost, keeps a chosen session warm, warns before an expensive cold send, and lists every local session on one board |
| [Focus Meter](#focus-meter) | `/focus`, `/focuslist` | A progress bar for a stated goal, built from Claude's own task checklist, with elapsed time, an ETA, and every open session's goal in one pane |
| [File Lock](#file-lock) | `/filelock` | Asks before Claude edits a file another open session touched in the last 30 minutes |
| [Privacy Shield](#privacy-shield) | `/shield`, `/shield strict`, `/shield off`, `/shield config` | Masks keys, personal details and business figures on screen, and keeps sensitive files and finance tools closed while you record |

## Requirements

- Claude Code with mods support turned on for your account.
- Run `claude plugin test` in any folder: "no hooks module to load" means mods can load.

## Install

```bash
claude plugin marketplace add artharpurna-code/growmidas-mods
```

```bash
claude plugin install cache-tracker@growmidas-mods
```

```bash
claude plugin install focus-meter@growmidas-mods
```

```bash
claude plugin install file-lock@growmidas-mods
```

```bash
claude plugin install privacy-shield@growmidas-mods
```

Then open a new session — a mod loads at session start, not on a reload.

**Update:** `claude plugin marketplace update growmidas-mods`, then `claude plugin update <mod>@growmidas-mods`, then open a new session.

**Remove:** `claude plugin uninstall <mod>@growmidas-mods`.

## Cache Tracker

Claude Code re-sends the whole conversation on every request. A cache hit costs roughly a tenth of the normal input price; once the cache window lapses, the next message rewrites it at up to double the input price.

- **Band above the prompt:** warm/fading/cold state, context size, the rewrite cost if it went cold right now, and this session's running spend.
- **`/warmkeep [hours|off]`:** keeps this session's cache warm with a small ping shortly before it would expire.
- **Cold-send guard:** sending into a big, cold session asks first — send anyway, compact, or cancel.
- **`/sessions`:** every local session in one pane — state, context, spend, with a keep-warm button.
- **`/handoff`:** runs the bundled `session-recap` skill, saves it, then offers to clear the chat and continue fresh with it as the first prompt.
- **`/warmth`:** status and settings (`window 5|60|auto`, `guard on|off`, `big 150k`, `warn on|off`).

Figures are estimates from Claude's published per-token prices; on a subscription plan they show up against your usage window, not a separate bill.

## Focus Meter

Type `/focus <what done looks like>`. Claude plans the work as a sized task checklist (S / M / L) through this mod's own tool, then marks tasks started and done as it goes.

- **Band:** a progress bar built from the weighted checklist, elapsed time, and a pace-based ETA once two tasks are done.
- **`/focuslist`:** this session's full checklist plus every other open session's focus goal. `/focuslist hide|show`, `/focuslist strict on|off` (blocks file edits before a plan exists), `/focuslist clear`.
- Each session writes `~/.claude/mods-data/focus-meter/<session-id>.json` so `/focuslist` can show every session. No extra model requests.

## File Lock

Running several Claude Code sessions in the same repo at once means two of them can quietly overwrite the same file. Before an edit, File Lock checks every other open session's ledger of recent edits.

- If another session touched the file in the last 30 minutes, asks: **Proceed**, **Move to a worktree** (only offered when git tracks the file), or **Cancel**.
- Zero tokens: each session keeps a small JSON ledger under `~/.claude/mods-data/file-lock/`, read before each edit. Nothing is added to the prompt.
- `/filelock on|off`, `/filelock window <minutes>`, or `/filelock` alone for status.

## Privacy Shield

Run `/shield` before you hit record.

- **Masks on screen:** API keys and tokens, `.env` values, emails, names, phone numbers, addresses, card/account/ID numbers, money, and figures next to business words. `/shield strict` also masks every large number and percentage.
- **Hides tool results** from mail, chat, task, calendar, file and finance tools — Claude still gets the real result, only the screen changes.
- **Keeps files closed:** `.env` files, SSH/cloud credentials, and finance documents (payroll, invoices, contracts, budgets). Finance tools stay closed too.
- **`/shield config`** writes `~/.claude/mods-data/privacy-shield/config.json` so you can list your own name (always shown), names to always hide, extra closed paths, and extra tool names.
- A red **SHIELD** indicator shows above the prompt and in the footer while it's on.

**Limits:** this changes what's drawn on screen and what Claude may open, not what's stored. Pattern matching can't catch everything written in plain words — check your footage before publishing.

---

## About this repo

Growmidas Mods is an independent rewrite — same category of problem (running several Claude Code sessions without losing track of cost, focus, collisions or privacy), different code, written from scratch by Growmidas Labs. It is not affiliated with, derived from, or endorsed by any other mod pack.

MIT licensed. See `LICENSE`.
