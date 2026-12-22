import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { FooterRunning, FooterStats } from '../types'

const EMPTY: FooterStats = { tools: 0, failed: 0, requests: 0, agents: [], input: 0, cached: 0, output: 0 }

const live = atom({ plugin: 'turn-footer', key: 'live' } as const, EMPTY)
const last = atom({ plugin: 'turn-footer', key: 'last' } as const, EMPTY)
const lines = atom({ plugin: 'turn-footer', key: 'lines' } as const, [] as { row: string; stats: FooterStats }[])
const running = atom({ plugin: 'turn-footer', key: 'running' } as const, [] as FooterRunning[])
// Who opened the turn that runs: the main thread, an agent by its id, or nobody ('') between two turns.
// In the state, so a reload keeps it. A /clear empties it.
const opener = atom({ plugin: 'turn-footer', key: 'opener' } as const, '')

export const clock = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
}

export const tokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n))

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

// The summary's parts, each with a tone: failures and a cold cache stand out, the rest stays dim like the engine's line.
// `rank` is what a narrow cell keeps: the lowest part goes first. Failures and the cache rate outlast the counts,
// and the agent count, the least useful at a glance, goes before all of them.
type Part = { t: string; c?: string; rank: number }

export const summary = (s: FooterStats) => {
  const parts: Part[] = []
  if (s.tools) parts.push({ t: plural(s.tools, 'tool'), rank: 3 })
  if (s.failed) parts.push({ t: `${s.failed} failed`, c: 'error', rank: 6 })
  if (s.agents.length) parts.push({ t: plural(s.agents.length, 'agent'), rank: 1 })
  if (s.requests) parts.push({ t: plural(s.requests, 'request'), rank: 2 })
  if (s.input || s.output) parts.push({ t: `${tokens(s.input)} in  ${tokens(s.output)} out`, rank: 4 })
  if (s.input) {
    const hit = Math.round((s.cached / s.input) * 100)
    parts.push({ t: `cache ${hit}%`, c: hit < 20 ? 'error' : hit < 50 ? 'warning' : undefined, rank: 5 })
  }
  return parts
}

// The desktop cell draws at one width, so it does not jump from turn to turn, unless the room beside the message box is less.
// 26 cells hold a typical turn in three rows: "12 tools · 5 requests", the tokens, the cache rate.
const CELL_COLUMNS = 26
const CELL_ROWS = 3
// A dot with a blank each side.
const SEPARATOR = 3

const rowsOf = (parts: Part[], width: number) => {
  const rows: Part[][] = []
  let used = 0
  for (const p of parts) {
    const row = rows.at(-1)
    if (row && used + SEPARATOR + p.t.length <= width) {
      row.push(p)
      used += SEPARATOR + p.t.length
    } else {
      rows.push([p])
      used = p.t.length
    }
  }
  return rows
}

// Packs the parts, in order, into at most CELL_ROWS rows of `width` cells, dropping the lowest rank until they fit.
// What is left is empty when not one part fits.
const pack = (parts: Part[], width: number) => {
  let kept = parts.filter(p => p.t.length <= width)
  for (;;) {
    const rows = rowsOf(kept, width)
    if (rows.length <= CELL_ROWS) return rows
    const lowest = kept.reduce((a, b) => (b.rank < a.rank ? b : a))
    kept = kept.filter(p => p !== lowest)
  }
}

export const register: Register = on => {
  // The turn each agent started in. An agent that runs on into a later turn is no part of that turn's counts.
  // An agent that the mod did not hear start, as after a reload, belongs to the turn it is first heard in.
  let turn = 0
  const startedIn = new Map<string, number>()
  // An agent that another one starts belongs to that one's turn.
  const parentTurn = new Map<string, number>()
  const turnOf = (agentId: string) => parentTurn.get(agentId) ?? startedIn.get(agentId)
  const isLate = (agentId: string | undefined) => {
    if (agentId === undefined) return false
    if (!startedIn.has(agentId)) startedIn.set(agentId, turn)
    return turnOf(agentId) !== turn
  }

  on('turn.start', async ($, e, next) => {
    // A subagent's run is a turn of its own, inside the main turn that these counts are for. A forked skill that the person types
    // has no main turn, so its agent opens the counts. One step takes the place, so a skill that starts with a main turn leaves it.
    const self = e.agentId ?? 'main'
    if ((await update($, opener, who => (self === 'main' || !who ? self : who))) === self) {
      turn++
      await update($, live, () => EMPTY)
    }
    if (e.agentId !== undefined) startedIn.set(e.agentId, turn)
    return next(e)
  })

  // The id comes here before the agent's first request ends, but the hooks on its turn.start may still run.
  on('agent.spawn', async ($, e, next) => {
    const r = await next(e)
    const from = e.parentAgentId === undefined ? undefined : turnOf(e.parentAgentId)
    if (r.agentId === undefined) return r
    if (from === undefined) parentTurn.delete(r.agentId)
    else parentTurn.set(r.agentId, from)
    return r
  })

  on('tool.call', async ($, e, next) => {
    const at = await $.clock.now()
    const id = e.tool_use_id ?? `${e.tool}:${at}`
    const main = e.agentId === undefined
    // The mod can be loaded for the first time inside a main turn, whose turn.start it then did not hear. A call that another
    // mod makes between two turns opens none.
    if (main && next.origin.plugin === 'engine' && !(await read($, opener))) await update($, opener, () => 'main')
    if (main) await update($, running, list => [...list, { id, name: e.tool.startsWith('mcp__') ? (e.tool.split('__').at(-1) ?? e.tool) : e.tool, at }])
    let ok = false
    try {
      const result = await next(e)
      ok = result.deny === undefined && !result.isError
      return result
    } finally {
      if (main) await update($, running, list => list.filter(t => t.id !== id))
      if (!isLate(e.agentId)) await update($, live, s => ({ ...s, tools: s.tools + 1, failed: s.failed + (ok ? 0 : 1) }))
    }
  })

  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    const usage = result.usage
    if (usage && !isLate(e.agentId)) {
      try {
        const agent = e.agentId
        await update($, live, s => ({
          ...s,
          requests: s.requests + 1,
          agents: agent && !s.agents.includes(agent) ? [...s.agents, agent] : s.agents,
          input: s.input + usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens,
          cached: s.cached + usage.cache_read_input_tokens,
          output: s.output + usage.output_tokens,
        }))
      } catch {
        // The summary is a convenience: a failed write must never break the model's response.
      }
    }
    return result
  })

  on('turn.complete', async ($, e, next) => {
    // A subagent's run is a turn of its own; its steps already counted toward the main turn.
    if (e.agentId === undefined) {
      const stats = await read($, live)
      await update($, last, () => stats)
    }
    // After the counts are kept: from here on, an agent that starts empties the live ones. A main turn can start while a forked
    // skill's end is handled here, and keeps its place.
    const self = e.agentId ?? 'main'
    await update($, opener, who => (who === self ? '' : who))
    return next(e)
  })

  // Claude Code adds the line that closes a turn as a row of the conversation, and draws it under that row's id. The line's time
  // is no key: after a background agent's report it counts from the prompt that started the agent, not from the turn's own start.
  // This comes together with the turn's turn.complete, before or after it. The next main turn waits for both, but an agent can start
  // between them and empty the live counts. So those stand only while the main turn is open, and the kept ones after that.
  on('session.append', { door: 'notice' }, async ($, e, next) => {
    if (e.message.name === 'turn_duration' && e.agentId === undefined) {
      // In this order: counts read before a turn that is still open cannot have been emptied.
      const counts = await read($, live)
      const stats = (await read($, opener)) === 'main' ? counts : await read($, last)
      await update($, lines, list => [...list, { row: e.uuid, stats }].slice(-100))
    }
    return next(e)
  })

  on('ui.render', { component: 'TurnDuration' }, async ($, e, next) => {
    const drawn = await next(e)
    const found = (await read($, lines)).find(l => l.row === e.requestId)
    if (!found) return drawn
    const { Box, Text } = $.ui.resolve(e)
    // The engine's line fills the row, so the summary goes on its own line under it, indented past the glyph.
    return (
      <Box flexDirection="column">
        {drawn}
        {/* Padding, not spaces: spaces in a proportional font fall short of two cells. */}
        <Box paddingLeft={2}>
          <Text>
            {summary(found.stats).map((p, i) => (
              <Text key={String(i)}>
                {i ? <Text dimColor>{'  ·  '}</Text> : null}
                <Text color={p.c} dimColor={p.c === undefined}>
                  {p.t}
                </Text>
              </Text>
            ))}
          </Text>
        </Box>
      </Box>
    )
  })

  // The desktop never raises TurnDuration, so there the summary is a cell beside the message box. The terminal keeps its line.
  on('ui.render', { component: 'BesidePrompt' }, async ($, e, next) => {
    if (e.surface !== 'desktop') return next(e)
    const stats = e.props.isWorking ? await read($, live) : await read($, last)
    const width = Math.min(e.props.maxColumns, CELL_COLUMNS)
    const rows = pack(summary(stats), width)
    if (!rows.length) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    // Every row is as wide as the cell, so a short summary and a long one take the same room.
    return (
      <Box flexDirection="column" width={width} flexShrink={0}>
        {rows.map((row, i) => (
          <Box key={String(i)} width={width} flexShrink={0}>
            {row.flatMap((p, j) => [
              ...(j
                ? [
                    <Box key={`s${j}`} width={SEPARATOR} flexShrink={0} justifyContent="center">
                      <Text dimColor>·</Text>
                    </Box>,
                  ]
                : []),
              <Box key={`p${j}`} flexShrink={0}>
                <Text color={p.c} dimColor={p.c === undefined}>
                  {p.t}
                </Text>
              </Box>,
            ])}
          </Box>
        ))}
      </Box>
    )
  })

  on('ui.render', { component: 'Spinner' }, async ($, e, next) => {
    const tool = (await read($, running)).at(-1)
    if (!tool || e.props.mode !== 'tool-use') return next(e)
    const now = await $.clock.now()
    return next({ ...e, props: { ...e.props, suffix: `… ${tool.name} ${clock(now - tool.at)}` } })
  })
}
