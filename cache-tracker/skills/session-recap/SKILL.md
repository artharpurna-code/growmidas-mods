---
name: session-recap
description: Use when the user says "session handoff", "wrap up session", "hand off", "recap this session", or wants a structured end-of-session summary before clearing context. Produces a chat-only handoff covering decisions, shipped changes, key files, running state, verification steps, deferrals, and open questions so a fresh agent can continue seamlessly.
---

# Session Recap

Produce a repeatable end-of-session summary so the user can `/clear` and start a fresh agent without losing continuity. The next agent should be able to pick up by reading this summary alone.

This is a **context-handoff artifact**, not a status report. The audience is a future instance of you, not a stakeholder.

Cache Tracker's `handoff` button and `/handoff` command run this skill, then offer to clear the chat and send the handoff as the fresh chat's first prompt.

## When to invoke

User says: "session handoff", "wrap up session", "hand off", "recap this session", "let's wrap up", "summarize before I clear", or any near-equivalent. Also invoke proactively if the user says they're about to `/clear` without having run it yet.

## How to produce the summary

1. **Review the full conversation**, not just the last few turns.
2. **Pull state from these sources, in order:**
   - Plan files referenced this session.
   - Task lists: in-progress or pending work.
   - Background processes started with `run_in_background` — their shell IDs matter to the next agent.
   - Files created or modified this session.
   - Memory files written or updated.
   - Unresolved questions: things asked that never got a clear answer.
3. **Do not audit the filesystem.** This is synthesis of this session only — no broad searches to re-discover what you already know you touched.
4. **Chat output only.** Do not write a file. Do not update memory.

## Output template — use exactly this structure, every time

```
# Session Handoff: <one-line title>

## Where it started
<2-3 sentences>

## Decisions locked + what shipped
- <decision or change>: <why, and where it lives>

## Key files for next session
- `<absolute path>`: <why it matters>

## Running state
- Background processes: <shell IDs + what + how to kill>, or "none"
- Dev servers / ports: <url + port>, or "none"
- Open worktrees / branches: <paths>, or "none"

## Verification
- `<command>`: <expected outcome>

## Deferred + open questions
- Deferred: <item>: <why>
- Open: <question>: <context>

## Pick up here
<1-2 sentences: the single most likely next action>
```

## Hard rules

1. Chat output only — never write the handoff to a file or memory.
2. Never invent state. Write "none" rather than omit a section.
3. Absolute paths always.
4. If a plan file drove the session, name it first in "Key files".
5. No emojis, no hype. Terse and concrete.
6. Background process IDs are load-bearing — always include them with the kill command.

## Anti-patterns

- Summarizing only the last few turns.
- Relative paths.
- Skipping "Running state" instead of writing "none".
- Writing the summary to a file.
- Adding a retrospective or recommending more than the single "Pick up here" line.
