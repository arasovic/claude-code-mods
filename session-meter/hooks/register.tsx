import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionContextBreakdown } from 'claude-code'

import type { MeterBreakdown, MeterHeld, MeterItem, MeterNote, MeterReading, MeterRequest, MeterReset, MeterResume, MeterSample, MeterTool } from '../types'

const PANE = 'ctx'
// A level fires again only once its figure has fallen this far below it: a window reset or a /compact.
const REARM = 10
// Pace needs this much history in the current window before it projects anything.
const PACE_MIN_MS = 10 * 60_000
const EIGHTHS = ' ▏▎▍▌▋▊▉'
const KEEP = 30
const TOAST_MS = 10_000

export const levels = (contextAt: number) => [
  { id: 'five_hour:80', kind: 'five_hour', at: 80 },
  { id: 'seven_day:80', kind: 'seven_day', at: 80 },
  { id: 'seven_day:90', kind: 'seven_day', at: 90 },
  { id: `context:${contextAt}`, kind: 'context', at: contextAt },
]
type Level = ReturnType<typeof levels>[number]
// The tool the model calls to compact or clear on its own; registered only when contextAction is not `suggest`.
const RESET = 'context_reset'
const RESET_TOOL = 'mcp__session-meter__context_reset'
// After a clear the model has only the handoff, so one shorter than this cannot carry the goal, state and next step.
const HANDOFF_MIN = 200
// Automatic continues in a row (the mod's own Continue prompt or handoff message) before a reset waits for the person.
const CONTINUE_LIMIT = 5
// A message from a person: typed in the terminal, or sent from the desktop app, Remote Control or Slack. A prompt from a
// plugin, another session, a background task or a channel is not, and neither is one that names no origin.
const PERSON = new Set(['composer', 'sdk', 'bridge', 'slack-ping'])
const LIMIT_NOTE = `This reset waits for the user because the work already continued on its own ${CONTINUE_LIMIT} times in a row, so tell the user in one line.`
const WAITING = `waiting for you after ${CONTINUE_LIMIT} automatic continues in a row`
const ACTIONS = ['suggest', 'compact', 'compact-or-clear'] as const
export type ContextAction = (typeof ACTIONS)[number]

// A value outside the manifest's choices or range falls back to the default, so a typo can never turn the tool on.
export const readOptions = (options: Readonly<Record<string, unknown>>) => {
  const action = ACTIONS.find(a => a === options.contextAction) ?? 'suggest'
  const at = Number(options.contextAt)
  return { action, contextAt: Number.isFinite(at) && at >= 10 && at <= 95 ? at : 60, commitNudge: options.commitNudge === true }
}

// git commit prints "[main abc1234] message"; a root commit or a detached HEAD puts more words before the hash.
const COMMITTED = /^\[[^\]\n]* [0-9a-f]{7,40}\] /m

// The same section is in review-ping, copied: a mod must work without the others, and mods cannot import each other.
// What may commit is matched loosely, as git itself then tells whether it did.
const COMMIT = /\bgit\b[^;&|\n]*\bcommit\b/g
// A shell word: bare, quoted, or both in a row.
const WORD = '(?:"[^"]*"|\'[^\']*\'|[^\\s"\';&|()])+'
const CD = new RegExp(`(?:^|[;&|(\\n])[ \\t]*cd[ \\t]+(?:--[ \\t]+)?(${WORD})`, 'g')
const DASH_C = new RegExp(`[ \\t]-C[ \\t]+(${WORD})`, 'g')

// The folders a command may commit in, each as git's own -C options: every `cd` ahead of a commit, then that commit's -C.
// git resolves each option against the one before, and answers nothing for a folder it cannot find. The session's own folder
// comes last, for a `cd` that only a subshell or a heredoc held. Empty when the command does not name a git commit.
export const commitPlaces = (command: string, home = '~') => {
  const cds = [...command.matchAll(CD)]
  const places = [...command.matchAll(COMMIT)].map(commit =>
    [...cds.filter(cd => cd.index < commit.index), ...commit[0].matchAll(DASH_C)].flatMap(([, word = '']) => ['-C', word.replace(/["']/g, '').replace(/^~(?=\/|$)/, home)]))
  return places.length === 0 ? [] : [...new Map([...places.slice(0, 20), []].map(place => [place.join('\n'), place])).values()]
}

type Place = { git: string[]; cwd: string; head: string }

const git = ($: EngineInterface, at: Pick<Place, 'git' | 'cwd'>, args: string[]) =>
  $.process.run([...at.git, ...args], { cwd: at.cwd }).catch(() => undefined)

// HEAD's hash; '' when there is no commit yet (git exits 1) or no repository (128), which the command itself may be about to make;
// undefined when git cannot say.
const readHead = async ($: EngineInterface, at: Pick<Place, 'git' | 'cwd'>) => {
  const r = await git($, at, ['rev-parse', '--verify', '-q', 'HEAD'])
  return r === undefined ? undefined : r.exitCode === 0 ? r.stdout.trim() : r.exitCode === 1 || r.exitCode === 128 ? '' : undefined
}

// HEAD in each folder the command may commit in, read before it runs.
const headsBefore = async ($: EngineInterface, command: string): Promise<Place[]> => {
  const places = commitPlaces(command, await $.env.get('HOME'))
  if (places.length === 0) return []
  const cwd = await $.session.cwd()
  const heads = await Promise.all(places.map(async place => {
    const at = { git: ['git', ...place], cwd }
    const head = await readHead($, at)
    return head === undefined ? [] : [{ ...at, head }]
  }))
  return heads.flat()
}

// The commits made since, newest first, as HEAD's own log names its moves: "commit: message", "commit (amend): message",
// "checkout: moving from …". So a branch switch is no commit, and neither is a command that failed before it committed.
const commitsSince = async ($: EngineInterface, before: Place) => {
  const head = await readHead($, before)
  if (!head || head === before.head) return []
  const log = await git($, before, ['log', '-g', '-n', '50', '--no-show-signature', '--format=%H %h %gs'])
  const moves = (log?.exitCode === 0 ? log.stdout : '').split('\n').filter(Boolean).map(row => {
    const [hash = '', short = '', ...why] = row.split(' ')
    return { hash, short, why: why.join(' ') }
  })
  const since = before.head === '' ? moves.length : moves.findIndex(move => move.hash === before.head)
  return moves.slice(0, Math.max(0, since)).flatMap(({ hash, short, why }, at) =>
    /^commit\b/.test(why) ? [{ hash, short, amended: why.startsWith('commit (amend)') ? moves[at + 1]?.hash : undefined }] : [])
}

// Reads right alone and beside another mod's note on the same commit, such as a request to review it. It leaves the
// user's own steps first: told to stop before them, models in live runs did the steps and then forgot the reset.
export const nudge = (pct: number) =>
  `session-meter: an automatic note the user does not see. The commit is done and the context window is ${Math.round(pct)}% full. Before you end this turn, call the ${RESET} tool without asking the user. First finish any review this commit still needs and the steps the user asked for in this turn.`

const WINDOWS = [
  { kind: 'five_hour', label: '5h' },
  { kind: 'seven_day', label: '7d' },
]

const reading = atom({ plugin: 'session-meter', key: 'reading' } as const, { context: null, limits: [] } as MeterReading)
const fired = atom({ plugin: 'session-meter', key: 'fired' } as const, [] as string[])
// The context level as the tool.call hook sees it: set by a note sent inside a turn or by the prompt's own context note,
// so one turn gets at most one context note. It never stands in for `fired`, which only a prompt sets.
const turnFired = atom({ plugin: 'session-meter', key: 'turnFired' } as const, [] as string[])
const breakdown = atom({ plugin: 'session-meter', key: 'breakdown' } as const, null as MeterBreakdown | null)
const history = atom({ plugin: 'session-meter', key: 'history' } as const, [] as number[])
const samples = atom({ plugin: 'session-meter', key: 'samples' } as const, [] as MeterSample[])
const notes = atom({ plugin: 'session-meter', key: 'notes' } as const, [] as MeterNote[])
const tools = atom({ plugin: 'session-meter', key: 'tools' } as const, [] as MeterTool[])
const requests = atom({ plugin: 'session-meter', key: 'requests' } as const, [] as MeterRequest[])
// The reset the model asked for, run when its turn ends, and the next step it leaves behind. Held by the host, so a
// hot reload of this module between the call, the reset and the Continue's dequeue keeps them.
const pending = atom({ plugin: 'session-meter', key: 'pending' } as const, null as MeterReset | null)
// The step a reset leaves, sent as a prompt of its own once the reset has run. A prompt dequeued ahead of that one carries
// the text instead, and the separate prompt is dropped when its turn comes.
const resume = atom({ plugin: 'session-meter', key: 'resume' } as const, null as MeterResume | null)
// What has no prompt of its own and goes hidden with the person's next message: what a compact that waits left, a step past
// the limit or one whose prompt was refused, and word of a reset that did not run.
const HELD_MAX = 3
const held = atom({ plugin: 'session-meter', key: 'held' } as const, [] as MeterHeld[])
const hold = ($: EngineInterface, item: MeterHeld) => update($, held, list => [...list, item].slice(-HELD_MAX))
// How many times in a row the mod continued the work on its own, counted when its prompt reaches the model. A message
// from a person sets it back to 0. A /clear empties it with the rest of the state, so turn.complete writes it again.
const continues = atom({ plugin: 'session-meter', key: 'continues' } as const, 0)

// Subagent ids never change type, so one lookup per id is enough.
const agentTypes = new Map<string, string>()

const valueOf = (r: MeterReading, kind: string) =>
  kind === 'context' ? (r.context ?? undefined) : r.limits.find(l => l.kind === kind)?.percentUsed

// The fired ids that stay fired: one whose figure has fallen REARM below its level is released.
const stillFired = (r: MeterReading, firedIds: readonly string[], list: readonly Level[]) =>
  firedIds.filter(id => {
    const level = list.find(l => l.id === id)
    const value = level && valueOf(r, level.kind)
    // A level at 10 would re-arm only at 0, so a low one re-arms at half its figure.
    return level !== undefined && (value === undefined || value >= level.at - Math.min(REARM, level.at / 2))
  })

export const cross = (r: MeterReading, firedIds: readonly string[], list = levels(60)) => {
  const kept = stillFired(r, firedIds, list)
  const fresh = list.filter(l => !kept.includes(l.id) && (valueOf(r, l.kind) ?? 0) >= l.at)
  return { fired: [...kept, ...fresh.map(l => l.id)], fresh }
}

export const duration = (ms: number) => {
  const min = Math.max(0, Math.floor(ms / 60_000))
  if (min >= 1440) return `${Math.floor(min / 1440)}d${Math.floor((min % 1440) / 60)}h`
  if (min >= 60) return `${Math.floor(min / 60)}h${min % 60}m`
  return `${min}m`
}

export const elapsed = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return ms < 60_000 ? `${(Math.max(0, ms) / 1000).toFixed(1)}s` : `${Math.floor(s / 60)}m${s % 60}s`
}

const resetsIn = (resetsAt: string | undefined, now: number) => (resetsAt ? Date.parse(resetsAt) - now : 0)

// inTurn: the note rides on a tool result in the middle of the model's work, whose next natural break is the end of the turn.
export const note = (r: MeterReading, fresh: readonly Level[], now: number, action: ContextAction = 'suggest', inTurn = false) => {
  const kinds = [...new Set(fresh.map(l => l.kind))]
  const lines = kinds.map(kind => {
    const pct = Math.round(valueOf(r, kind) ?? 0)
    const resets = duration(resetsIn(r.limits.find(l => l.kind === kind)?.resetsAt, now))
    if (kind === 'five_hour')
      return `- The 5-hour usage window is at ${pct}% (resets in ${resets}). Tell the user in one short line. Do not stop or slow down: the session continues automatically at the usage limit, so hitting it only pauses work until the reset.`
    if (kind === 'seven_day')
      return `- The 7-day usage window is at ${pct}% (resets in ${resets}). Warn the user clearly: if it runs out, work stops and does NOT resume on its own when the reset is over 24 hours away. Before starting any large new task, ask the user whether to proceed.`
    if (action !== 'suggest' && inTurn)
      return `- The context window is ${pct}% full. Before you end this turn, call the ${RESET} tool yourself, without asking the user. First finish the steps the user asked for in this turn.`
    if (action !== 'suggest')
      return `- The context window is ${pct}% full. At the next natural break, call the ${RESET} tool yourself, as its description says. Do not ask the user first.`
    return `- The context window is ${pct}% full. From now on, when a request starts new work: if it continues the current work, suggest /compact at a natural break; if it is unrelated and needs nothing from this conversation, suggest a fresh session (/clear or a new terminal); if it is new but needs a few facts from here, suggest a short handoff and then a fresh session. If the current request already starts new work, apply this now. Suggest it once; the user decides.`
  })
  return ['session-meter: an automatic note the user does not see. Mention it once; do not repeat it in later replies.', ...lines].join('\n')
}

const noteLabel = (fresh: readonly Level[]) => {
  const top = new Map(fresh.map(l => [l.kind, l.at]))
  const name: Record<string, string> = { five_hour: '5h window', seven_day: '7d window', context: 'context' }
  return [...top].map(([kind, at]) => `${name[kind]} crossed ${at}%`).join(', ')
}

// The usage line the person sees. The note only asks the model to pass the warning on, and in live runs Haiku did not.
// One line for both windows, so that a prompt never shows two.
const usageToast = (r: MeterReading, fresh: readonly Level[], now: number) =>
  r.limits
    .filter(limit => fresh.some(l => l.kind === limit.kind))
    .map(limit => {
      const name = limit.kind === 'five_hour' ? '5-hour' : '7-day'
      const resets = limit.resetsAt ? `, resets in ${duration(resetsIn(limit.resetsAt, now))}` : ''
      return `${name} usage at ${Math.round(limit.percentUsed)}%${resets}`
    })
    .join(' · ')

// Projects when a window fills, from the samples taken since its last reset; idle time counts, so it errs late, not early.
export const pace = (list: readonly MeterSample[], kind: string, now: number) => {
  const mine = list.filter(s => s.kind === kind)
  const last = mine.at(-1)
  if (!last) return { kind: 'measuring' as const }
  const first = mine.find(s => s.resetsAt === last.resetsAt)
  if (!first || now - first.at < PACE_MIN_MS || last.pct <= first.pct) return { kind: 'measuring' as const }
  const perMs = (last.pct - first.pct) / (now - first.at)
  const fullIn = (100 - last.pct) / perMs
  const resets = resetsIn(last.resetsAt, now)
  return fullIn < resets ? { kind: 'full' as const, inMs: fullIn } : { kind: 'fine' as const }
}

// A bar chart in braille, two values per cell and four dots of height per row, bottom row first in the dot math.
export const braille = (values: readonly number[], max: number, cols: number, rows: number) => {
  const LEFT = [0x40, 0x04, 0x02, 0x01]
  const RIGHT = [0x80, 0x20, 0x10, 0x08]
  const heights = values.slice(-cols * 2).map(v => Math.round((Math.min(v, max) / Math.max(1, max)) * rows * 4))
  if (heights.length % 2) heights.unshift(0)
  return Array.from({ length: rows }, (_, r) => {
    const floor = (rows - 1 - r) * 4
    let line = ''
    for (let i = 0; i < heights.length; i += 2) {
      const dots = (h: number, bits: number[]) => bits.slice(0, Math.max(0, Math.min(4, h - floor))).reduce((a, b) => a | b, 0)
      line += String.fromCharCode(0x2800 + dots(heights[i] ?? 0, LEFT) + dots(heights[i + 1] ?? 0, RIGHT))
    }
    return line
  })
}

export const cells = (part: number, whole: number, width: number) => (whole > 0 ? Math.round((part / whole) * width) : 0)

export const tokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n))

export const heaviest = (b: Pick<SessionContextBreakdown, 'memoryFiles' | 'mcpTools' | 'skills' | 'slashCommands' | 'agents'>) => {
  const servers = new Map<string, number>()
  for (const t of b.mcpTools) if (t.isLoaded) servers.set(t.serverName, (servers.get(t.serverName) ?? 0) + t.tokens)
  const items: MeterItem[] = [
    ...b.memoryFiles.map(f => ({ name: f.path.split('/').pop() ?? f.path, tokens: f.tokens })),
    ...[...servers].map(([name, n]) => ({ name: `${name} MCP`, tokens: n })),
    ...(b.skills ? [{ name: 'Skills listing', tokens: b.skills.tokens }] : []),
    ...(b.slashCommands ? [{ name: 'Slash commands', tokens: b.slashCommands.tokens }] : []),
    ...b.agents.map(a => ({ name: `${a.agentType} agent`, tokens: a.tokens })),
  ]
  return items.sort((x, y) => y.tokens - x.tokens).slice(0, 3)
}

// What a tool call is about, in a few words: the command, the file's name, the pattern, the URL.
export const target = (input: Record<string, unknown>) => {
  for (const key of ['command', 'file_path', 'path', 'pattern', 'url', 'description', 'query', 'prompt', 'skill']) {
    const value = input[key]
    if (typeof value !== 'string' || !value) continue
    const text = key === 'file_path' || key === 'path' ? (value.split('/').pop() ?? value) : value
    return text.replace(/\s+/g, ' ').trim()
  }
  return ''
}

export const toolName = (tool: string) => (tool.startsWith('mcp__') ? (tool.split('__').at(-1) ?? tool) : tool)

// Rows are runs of styled text. The terminal draws them on a grid of cells, so frames pad and cut them exactly.
// Other surfaces draw text in a proportional font, where spaces line nothing up: there a row is a flex line.
// `fill` stretches, `w` is a column that many characters wide (`right` aligns it), `keep` never gives way when
// the line runs short, a Bar draws `parts` as real bars in place of its `cells`, a Spark draws a bar per value,
// and a Group takes an equal share of the line.
export type Seg = { t: string; c?: string; d?: boolean; b?: boolean; fill?: boolean; w?: number; right?: boolean; keep?: boolean }
type Bar = { cells: Seg[]; parts: { n: number; c?: string }[] }
type Spark = { spark: readonly number[]; max: number; c: string }
type Group = { group: Row }
type Row = (Seg | Bar | Spark | Group)[]

// The empty part of a bar where the surface draws real bars.
const TRACK = 'userMessageBackgroundHover'

const segs = (row: Row): Seg[] => row.flatMap(s => ('t' in s ? [s] : 'cells' in s ? s.cells : 'group' in s ? segs(s.group) : []))

const width = (row: Row) => segs(row).reduce((n, s) => n + s.t.length, 0)

export const fit = (row: Row, w: number): Seg[] => {
  const out: Seg[] = []
  let n = 0
  for (const s of segs(row)) {
    const room = w - n
    if (room <= 0) break
    if (s.t.length <= room) {
      out.push(s)
      n += s.t.length
    } else {
      out.push({ ...s, t: `${s.t.slice(0, room - 1)}…` })
      n = w
    }
  }
  if (n < w) out.push({ t: ' '.repeat(w - n) })
  return out
}

const spread = (left: Row, right: Row, w: number): Row => [...left, { t: ' '.repeat(Math.max(1, w - width(left) - width(right))), fill: true }, ...right]

const zone = (pct: number) => (pct >= 80 ? 'error' : pct >= 60 ? 'warning' : 'success')

// The meter's fill split at the zone edges, so a real bar warms as it fills, as the terminal's cells do.
export const zoneParts = (pct: number) => {
  const p = Math.min(100, Math.max(0, pct))
  return [{ n: Math.min(p, 60), c: 'success' }, { n: Math.min(Math.max(p - 60, 0), 20), c: 'warning' }, { n: Math.max(p - 80, 0), c: 'error' }, { n: 100 - p }]
}

// A meter with eighth-cell precision; filled cells take the colour of the zone they sit in, so the bar warms as it fills.
export const meter = (pct: number, w: number): Seg[] => {
  const eighths = Math.round((Math.min(100, Math.max(0, pct)) / 100) * w * 8)
  const out: Seg[] = []
  for (let i = 0; i < w; i++) {
    const left = eighths - i * 8
    const ch = left >= 8 ? '█' : left > 0 ? (EIGHTHS[left] ?? ' ') : '·'
    const seg = left > 0 ? { t: ch, c: zone(((i + 1) / w) * 100) } : { t: ch, d: true }
    const prev = out.at(-1)
    if (prev && prev.c === seg.c && prev.d === seg.d) prev.t += ch
    else out.push(seg)
  }
  return out
}

export type Reset = MeterReset
type Compact = Extract<Reset, { mode: 'compact' }>

// Reads the model's context_reset call: the reset to run after the turn, or why it is refused.
export const checkReset = (input: Record<string, unknown>, action: ContextAction): Reset | string => {
  const next = typeof input.next === 'string' ? input.next.trim() : ''
  const handoff = typeof input.handoff === 'string' ? input.handoff.trim() : ''
  if (input.mode === 'compact') return next ? { mode: 'compact', next, ...(input.wait === true ? { wait: true as const } : {}) } : { mode: 'compact' }
  if (input.mode !== 'clear' || action !== 'compact-or-clear') return `mode must be ${action === 'compact-or-clear' ? '"compact" or "clear"' : '"compact"'}.`
  if (handoff.length < HANDOFF_MIN)
    return `A clear needs a \`handoff\` of at least ${HANDOFF_MIN} characters: the new session sees nothing else. Give the goal, what is done, the decisions taken, the files that matter and the next step.`
  return { mode: 'clear', handoff }
}

const resetSpec = (action: ContextAction) => {
  const canClear = action === 'compact-or-clear'
  return {
    name: RESET,
    description: [
      'Compacts this conversation after your turn ends, then sends `next` back to you as a new prompt, so the work goes on without the user.',
      'Set `wait` to true when the next step is the user\'s, such as a decision or an answer: the compaction then runs and waits for the user, and `next`, if given, is what to remember; it reaches you with the user\'s next message.',
      'Call it yourself, without asking, once session-meter has said the context is full and you reach a natural break: a step is done and nothing is half-edited. Never call it in the middle of a step.',
      ...(canClear
        ? ['Use mode "clear" instead when the next work does not build on this conversation. The conversation is cleared and the new session sees only your `handoff`, so it must carry the goal, what is done, the decisions taken, the files that matter and the next step.']
        : []),
      'Write your whole reply as a `text` block before the call, including any question or choice you put to the user: a `thinking` block is hidden or summarized, so it cannot carry a reply. After the call, end your turn with one short line, or, if it answered "Not run yet", with your whole reply.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: canClear ? ['compact', 'clear'] : ['compact'] },
        next: { type: 'string', description: 'For compact: the step the work continues with. Leave it out when nothing is left to do: the compaction then waits for the user. With `wait`: what to remember until the user\'s next message.' },
        wait: { type: 'boolean', description: 'For compact: true when the next step is the user\'s. No prompt is sent; the compaction waits for them.' },
        ...(canClear ? { handoff: { type: 'string', description: 'For clear: everything the new session needs, in full.' } } : {}),
      },
      required: ['mode'],
    },
    isDeferred: false as const,
  }
}

// The handoff goes to disk before the clear, so a failed submit cannot lose it.
const saveHandoff = async ($: EngineInterface, handoff: string, cwd: string) => {
  const at = new Date(await $.clock.now())
  const sessionId = await $.session.id()
  const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'))
  const project = (cwd.split('/').filter(Boolean).pop() ?? 'root').replace(/[^\w.-]+/g, '-')
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}`
  const path = `${home ?? cwd}/.claude/handoffs/${stamp}-clear-${project}-${sessionId.slice(0, 8)}.md`
  await $.fs.write(path, `# Handoff before /clear\n\n- Cwd: ${cwd}\n- Session: ${sessionId}\n\n${handoff}\n`)
  return home ? path.replace(home, '~') : path
}

const refresh = async ($: EngineInterface) => {
  const { context, rateLimits } = await $.session.usage({ breakdown: 'summary' })
  const b = context.breakdown
  // The breakdown measures against the compaction window (CLAUDE_CODE_AUTO_COMPACT_WINDOW when set); `context.percent` uses the model's full window.
  await update($, reading, () => ({ context: b?.percentage ?? context.percent ?? null, limits: [...rateLimits] }))
  if (!b) return
  await update($, breakdown, () => ({
    percent: b.percentage,
    tokens: b.totalTokens,
    window: b.rawMaxTokens,
    threshold: b.isAutoCompactEnabled ? b.autoCompactThreshold : undefined,
    categories: b.categories.filter(c => !c.isDeferred).map(c => ({ name: c.name, tokens: c.tokens, color: c.color, kind: c.kind })),
    heaviest: heaviest(b),
  }))
}

// What $.session.compact says when another turn, or a typed /compact, came first (Claude Code 2.1.354). The session's state does
// not tell: it is busy too while only a background agent works.
const TURN_RUNS = /a turn is (?:running|in flight)|a newer turn began/

// Compacts, or says why the compaction did not run. A headless host queues a /compact, which runs bare: its arguments would
// stay in the conversation, shown and sent beside the Continue that already carries the step.
const compact = async ($: EngineInterface, job: Compact, isRepl: boolean, contextAt: number) => {
  if (isRepl) {
    const instructions = !job.next ? undefined : job.wait ? `Keep in mind for the user's next message: ${job.next}` : `The work continues with: ${job.next}`
    // Without the host's "HooksError: session-meter: $.session.compact: ", since the person reads it too.
    return $.session.compact(instructions === undefined ? undefined : { instructions }).then(
      done => done.skip,
      (err: unknown) => String(err).replace(/^.*\$\.session\.compact: |\.$/g, ''),
    )
  }
  const { text } = await $.command.run({ command: 'compact' })
  // A queued /compact that failed or was refused resolves like one that ran. After one that ran, the host does not know the
  // size of the next request until its response, so a known size and a context that is still full tell of a failure.
  await refresh($)
  const isKnown = (await $.session.usage()).promptCache?.recacheTokens !== undefined
  return isKnown && ((await read($, reading)).context ?? 0) >= contextAt ? text || 'the conversation was not compacted' : undefined
}

// Sends the step a reset left. The prompt.submit hook hands it to a prompt that runs ahead of this one, and keeps it for the
// person when a hook beneath refuses it. A send that never got there leaves it here, and it then waits for the person too.
const sendStep = async ($: EngineInterface, step: MeterResume) => {
  await update($, resume, () => step)
  const hasEntered = await $.prompt.submit({ text: step.alone }).then(sent => sent.drop === undefined, () => false)
  if (hasEntered) return
  let isLeft = false
  await update($, resume, r => {
    isLeft = r?.alone === step.alone && !r.taken
    // A later reset can have stored its own step by now.
    return r?.alone === step.alone ? null : r
  })
  if (isLeft) await hold($, { text: step.carried })
}

// What a prompt took along for the model.
type Carried = { step: MeterResume | undefined; waiting: MeterHeld[]; levels: string[] }

// For a prompt the model never read: what it took along goes back, to go with the next one.
const putBack = async ($: EngineInterface, { step, waiting, levels: noted }: Carried) => {
  if (waiting.length > 0) await update($, held, list => [...waiting, ...list].slice(-HELD_MAX))
  if (noted.length > 0) await update($, fired, ids => ids.filter(id => !noted.includes(id)))
  if (!step) return
  // The step goes back to its own prompt. When that one has gone by, or is the one refused, it waits for the person.
  let hasPrompt = false
  await update($, resume, r => {
    hasPrompt = r?.alone === step.alone
    return hasPrompt ? { alone: step.alone, carried: step.carried } : r
  })
  if (!hasPrompt) await hold($, { text: step.carried })
}

// A message from the person, and whether it has entered the conversation: one they take back from the queue never does.
type Typed = { text: string; sessionId: string; isRead: boolean }

// The prompt of a turn the person stopped before the model answered: the id of its row, and what it took along.
type Stopped = { carried: Carried; row: string; sessionId: string }

// Esc then takes the prompt back out of the conversation, but not when text stands in the input box, another message waits or the
// prompt was the mod's own. Only the conversation tells which.
const isTakenBack = async ($: EngineInterface, { row, sessionId }: Stopped) => {
  try {
    return sessionId === (await $.session.id()) && 'deny' in (await $.session.messages({ after: row }))
  } catch {
    return false
  }
}

const sample = async ($: EngineInterface, limits: MeterReading['limits']) => {
  const at = await $.clock.now()
  await update($, samples, list => [...list, ...limits.map(l => ({ kind: l.kind, at, pct: l.percentUsed, resetsAt: l.resetsAt }))].slice(-200))
}

const agentLabel = async ($: EngineInterface, id: string | undefined) => {
  if (!id) return 'main'
  // The engine's own forks (compaction, memory) carry ids no list names, so they are never cached.
  const type = agentTypes.get(id) ?? (await $.agent.list()).find(a => a.id === id)?.type
  if (type) agentTypes.set(id, type)
  return type ?? 'fork'
}

// What a main-thread tool result carries besides the tool's own output: the commit nudge, or else the context note
// for a threshold crossed inside this turn. One text at most, so the two never stack. The nudge wins, as it already
// tells the model to call the tool. Both settle only the turn's own level: a model that ignores them hears of the
// crossing once more at the next prompt, and a model that compacted does not.
type AfterCall = { isCommit: boolean; isError: boolean; places: readonly Place[]; output: unknown; contextAt: number; thresholds: ReturnType<typeof levels>; live: ContextAction }
const textAfterCall = async ($: EngineInterface, { isCommit, isError, places, output, contextAt, thresholds, live }: AfterCall) => {
  // The reset this note would ask for is already set.
  if (await read($, pending)) return
  const stdout = (output as { stdout?: unknown } | null)?.stdout
  const hasCommitted = isCommit && ((typeof stdout === 'string' && COMMITTED.test(stdout)) || (await Promise.all(places.map(place => commitsSince($, place)))).some(commits => commits.length > 0))
  // A level that fired stays quiet until it re-arms, so most calls end here without a measure.
  const contextId = `context:${contextAt}`
  const isArmed = !(await read($, turnFired)).includes(contextId)
  if (!hasCommitted && (isError || !isArmed)) return
  // session.measure runs after a turn, not a step, so the stored reading is from before this turn. The summary
  // breakdown is the figure prompt.submit and the tool compare with contextAt; the plain figure runs on the model's window.
  await refresh($)
  const current = await read($, reading)
  const pct = current.context ?? 0
  const context = thresholds.filter(l => l.kind === 'context')
  // The measure also re-arms the turn's level, as prompt.submit does for its own. Parallel calls meet in this
  // update: only the first sees the level fresh.
  let isFresh = false
  await update($, turnFired, ids => {
    const crossed = cross(current, ids, context)
    isFresh = crossed.fresh.length > 0
    return crossed.fired
  })
  const now = await $.clock.now()
  if (hasCommitted && pct >= contextAt) {
    await update($, notes, list => [...list, { at: now, text: `commit at ${Math.round(pct)}%: asked to compact` }].slice(-5))
    return nudge(pct)
  }
  if (!isFresh) return
  await update($, notes, list => [...list, { at: now, text: `${noteLabel(context)} in a turn` }].slice(-5))
  return note(current, context, now, live, true)
}

export const register: Register = (on, options) => {
  const { action, contextAt, commitNudge } = readOptions(options)
  const thresholds = levels(contextAt)
  // A plain -p run ends with the turn, so the tool would only stop the work. The desktop app is headless too,
  // but it stays open and attaches as a surface, which a -p run never does.
  let live: ContextAction = 'suggest'
  // Only the REPL can compact from a hook; a headless host compacts through a queued /compact.
  let isRepl = false
  // Whether this main turn has shown the person any text. A model can put its whole reply in thinking, which
  // is hidden or summarized, and then reset; an instruction alone did not stop that (0.4.19). Checked only on a compact
  // that waits (no `next`, or `wait`), which hands the turn to the person; a reset with a next step goes on alone.
  // ponytail: any text counts, a one-line progress note too; compare against the reply if that slips through.
  // A reload of this module mid-turn resets it, which can only refuse wrongly: the refused reset still runs at the end.
  let isTextShown = false
  // What the person wrote over the turn that runs: a message can come in while the model still writes its handoff.
  let typedInTurn: Typed[] = []
  // The reset the model asked for last, from its call until it has run. A message from the person can still enter the old
  // conversation in that time. A clear empties $.state, so what they wrote and which notes went out is kept here.
  let asked: { mode: Reset['mode']; sessionId: string; typed: Typed[]; fired: readonly string[]; isRunning: boolean } | undefined
  // What the prompt that opened this turn took along, until the model's first text or tool call. In the terminal, Esc before that can
  // take the prompt back, with all that came with it. The host does so after turn.complete, so the next prompt checks.
  let unread: Carried | undefined
  let promptRow: string | undefined
  let stopped: Stopped | undefined
  // The step messages the mod sent. One goes through only while its step is the stored one: a /clear the person typed empties
  // the store, and a later reset puts its own step there.
  const sent = new Set<string>()

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'ctx', description: 'Show what fills the context window and how fast limits run down' })
    isRepl = e.isInteractive
    // An options change reloads this module and runs session.start again, but an app attached before raises no
    // session.attach, so the reload reads the roster itself. At the app's first start the roster is still empty.
    const isAttached = !isRepl && (await $.session.surfaces()).some(s => s !== 'terminal')
    if ((isRepl || isAttached) && live !== action) {
      live = action
      await $.tool.register(resetSpec(live))
    }
    await refresh($)
    await sample($, (await read($, reading)).limits)
    // Only the terminal REPL: the desktop app runs without one and shows context in its own sidebar.
    if (options.autoOpen !== false && e.surface === 'terminal') void $.ui.open({ id: PANE, title: 'Session' })
    return next(e)
  })

  on('session.attach', async ($, e, next) => {
    if (e.surface !== 'terminal' && live !== action) {
      live = action
      await $.tool.register(resetSpec(live))
    }
    return next(e)
  })

  on('command.run', { command: 'ctx' }, async $ => {
    await refresh($)
    const opened = await $.ui.open({ id: PANE, title: 'Session' })
    return { text: opened.isPlaced ? 'Session pane opened.' : `Session pane is waiting: ${opened.reason}` }
  })

  on('session.measure', async ($, e, next) => {
    await update($, reading, r => ({ context: r.context, limits: [...e.rateLimits] }))
    if (e.changed.includes('rateLimits')) await sample($, e.rateLimits)
    if (e.changed.includes('context')) {
      if (e.context.tokens !== undefined) await update($, history, list => [...list, e.context.tokens ?? 0].slice(-120))
      await refresh($)
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    const isPerson = !!e.origin && PERSON.has(e.origin.kind) && !e.isMeta && !e.command
    const last = stopped
    stopped = undefined
    if (last && (await isTakenBack($, last))) await putBack($, last.carried)
    // Nothing measures between a compaction and the prompt after it, so the stored reading can still be the full
    // window from before it. Measured first: a measure that throws skips the whole hook before a prompt takes the step.
    await refresh($)
    const pct = (await read($, reading)).context
    let prompt = e
    let isDropped = false
    let taken: MeterResume | undefined
    const isStep = e.origin?.kind === 'plugin' && sent.has(e.text)
    // A meta prompt takes no context and a slash command may not reach the model, so both leave the step to its own prompt.
    if (await read($, resume))
      await update($, resume, r => {
        isDropped = false
        taken = undefined
        if (!r) return r
        if (e.origin?.kind === 'plugin' && e.text === r.alone) {
          isDropped = r.taken === true
          taken = r
          return null
        }
        if (r.taken || isStep || e.isMeta || e.command) return r
        taken = r
        return { ...r, taken: true as const }
      })
    if (isDropped) return { drop: 'session-meter: an earlier message already carried the next step; skipped this copy' }
    if (isStep && !taken) return { drop: 'session-meter: this step is out of date; skipped it' }
    if (taken && e.text !== taken.alone) prompt = { ...prompt, context: [...(prompt.context ?? []), taken.carried] }
    // A background task or another session leaves what waits for the person.
    let waiting: MeterHeld[] = []
    if (isPerson && (await read($, held)).length > 0) {
      await update($, held, list => ((waiting = [...list]), []))
      // Below the level a compaction has run since, so word that one did not run is out of date.
      waiting = waiting.filter(h => !h.isNotRun || pct === null || pct >= contextAt)
      prompt = { ...prompt, context: [...(prompt.context ?? []), ...waiting.map(h => h.text)] }
    }
    const r = await read($, reading)
    const crossed = cross(r, await read($, fired), thresholds)
    await update($, fired, () => crossed.fired)
    const reset = asked && (await $.session.id()) === asked.sessionId ? asked : undefined
    if (reset) reset.fired = crossed.fired
    // The turn's level follows: released by the same drop, and set when this prompt carries the context note, so no
    // second note follows from a tool result in this turn.
    const contextId = `context:${contextAt}`
    const isContextFresh = crossed.fresh.some(l => l.kind === 'context')
    await update($, turnFired, ids => {
      const kept = stillFired(r, ids, thresholds)
      return isContextFresh && !kept.includes(contextId) ? [...kept, contextId] : kept
    })
    let usage = ''
    if (crossed.fresh.length > 0) {
      const now = await $.clock.now()
      await update($, notes, list => [...list, { at: now, text: noteLabel(crossed.fresh) }].slice(-5))
      usage = usageToast(r, crossed.fresh, now)
      prompt = { ...prompt, context: [...(prompt.context ?? []), note(r, crossed.fresh, now, live)] }
    }
    // Listed before it goes on: it can enter the conversation before next resolves.
    const typed: Typed = { text: e.text, sessionId: await $.session.id(), isRead: false }
    if (isPerson && e.turnId !== undefined) typedInTurn.push(typed)
    if (isPerson) reset?.typed.push(typed)
    const carried: Carried = { step: taken, waiting, levels: crossed.fresh.map(l => l.id) }
    // A settings hook or another mod beneath can refuse the prompt.
    const undo = async () => {
      typedInTurn = typedInTurn.filter(t => t !== typed)
      if (reset) reset.typed = reset.typed.filter(t => t !== typed)
      await putBack($, carried)
    }
    const result = await next(prompt).catch(async (err: unknown) => {
      await undo()
      throw err
    })
    if (result.drop !== undefined) {
      await undo()
      return result
    }
    if (usage) $.ui.toast(usage, { timeoutMs: TOAST_MS })
    if (isPerson) await update($, continues, () => 0)
    else if (taken) await update($, continues, n => n + 1)
    if (isRepl && e.turnId === undefined) unread = carried
    return result
  })

  // By its text: a row that the desktop app's message makes does not name the person as its origin.
  on('session.append', async ($, e, next) => {
    if (e.agentId === undefined && e.door === 'prompt') promptRow = e.uuid
    const isMessage = e.agentId === undefined && (e.door === 'prompt' || e.door === 'delivery')
    const waiting = isMessage ? [...typedInTurn, ...(asked?.typed ?? [])].filter(t => !t.isRead) : []
    if (waiting.length > 0) {
      const row = e.message.content.map(block => (block.type === 'text' ? block.text : '')).join('\n')
      const id = await $.session.id()
      for (const t of waiting) if (t.sessionId === id && t.text && row.includes(t.text)) t.isRead = true
    }
    return next(e)
  })

  on('tool.call', { tool: RESET_TOOL }, async ($, e) => {
    // After a /clear no session.start runs, so the stored reading is stale until measured again.
    await refresh($)
    const pct = (await read($, reading)).context ?? 0
    const checked = checkReset(e as unknown as Record<string, unknown>, action)
    if (e.agentId !== undefined) return { isError: true as const, result: 'Only the main conversation can reset its context.' }
    // A message queued ahead of the /compact or /clear gets a turn of its own first.
    if (asked?.isRunning && asked.sessionId === (await $.session.id()))
      return { isError: true as const, result: `Already set: the ${asked.mode} you asked for before runs when this turn ends, and what you left for after it still follows. End your turn.` }
    if (pct < contextAt) return { isError: true as const, result: `The context is only ${Math.round(pct)}% full; wait for session-meter's note.` }
    if (typeof checked === 'string') return { isError: true as const, result: checked }
    // A reset that would go on alone waits for the person once the work has gone on alone CONTINUE_LIMIT times in a row.
    // The job keeps the decision, so the turn's end runs what the model was told here.
    const isAtLimit = (await read($, continues)) >= CONTINUE_LIMIT
    // A clear that waits would leave the person an empty screen, so the conversation stays until they write.
    if (checked.mode === 'clear' && isAtLimit)
      return { isError: true as const, result: `Not run: the work already continued on its own ${CONTINUE_LIMIT} times in a row. End your turn now, and tell the user in it what is done and what comes next. Call ${RESET} again in the turn that answers their next message.` }
    asked = { mode: checked.mode, sessionId: await $.session.id(), typed: [...typedInTurn], fired: await read($, fired), isRunning: false }
    const isLimited = checked.mode === 'compact' && !!checked.next && !checked.wait && isAtLimit
    const reset: Reset = isLimited ? { ...checked, limited: true as const } : checked
    const limit = isLimited ? ` ${LIMIT_NOTE}` : ''
    if (reset.mode === 'compact' && (reset.wait || reset.limited || !reset.next) && !isTextShown) {
      // Told to write text and call again, a model kept writing the reply as thinking before each call (0.4.23): it
      // wrote text only in a message with no tool call. So the reset is kept and runs if the turn's last message shows text.
      await update($, pending, () => ({ ...reset, needsText: true as const }))
      return {
        isError: true as const,
        result: `Not run yet: this turn has no \`text\` block. Your reply is in a \`thinking\` block, which is hidden or summarized, so it cannot carry a reply. Now end your turn with your whole reply as a \`text\` block (the answer, any table, any question) and no tool call. The compaction then runs after your turn.${limit} Do not call context_reset again, and do not tell the user the compaction failed.`,
      }
    }
    await update($, pending, () => reset)
    return { result: `The ${reset.mode} runs when this turn ends.${limit} If your visible reply left out anything you meant to tell the user, write it now. Then end your turn with one short line.` }
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined) return result
    const lost = unread
    unread = undefined
    if (lost && promptRow && e.reason === 'aborted') stopped = { carried: lost, row: promptRow, sessionId: await $.session.id() }
    const job = await read($, pending)
    if (!job) return result
    await update($, pending, () => null)
    // None after a reload of this module between the call and here: then what the person wrote since is not known.
    const own = asked ?? { mode: job.mode, sessionId: await $.session.id(), typed: [], fired: await read($, fired), isRunning: false }
    asked = own
    // The person's own /clear ends the conversation that the reset was for, so nothing of it goes into the next one.
    const isOver = async () => (await $.session.id()) !== own.sessionId
    // A reset that waited for another turn can find that the person has written since.
    const isLimited = job.mode === 'compact' && job.limited === true && (await read($, continues)) >= CONTINUE_LIMIT
    const wait = job.mode === 'compact' && (job.wait || isLimited || !job.next)
    let isDeferred = false
    // The model was told its reset would run, and its level stays noted, so the person's next message says it did not.
    const notRun = async (why: string) => {
      const step = job.mode === 'compact' && job.next ? ` You left this for after it: ${job.next}` : ''
      await hold($, {
        text: `session-meter did not run the ${job.mode} you asked for before this message: ${why}. The conversation is as it was.${step}\nHandle this message first. Then call ${RESET} again at the next natural break.`,
        isNotRun: true,
      })
    }
    let saved: string | undefined
    try {
      if (await isOver()) return result
      // An interrupted turn hands control back to the user: no reset behind their back.
      if (e.reason !== 'answer') {
        await notRun(e.reason === 'aborted' ? 'the user stopped the turn' : 'the turn ended in an error')
        return result
      }
      // The turn's answer, not isTextShown: a reload between the refusal and here would reset the flag.
      if (job.mode === 'compact' && job.needsText && !e.answer.trim()) {
        await notRun('the turn ended without text')
        $.ui.toast('session-meter: compaction skipped: the turn ended without text')
        return result
      }
      let step: MeterResume | undefined
      if (job.mode === 'compact') {
        // An auto-compact later in the turn, or the person's own /compact, leaves nothing to compact.
        await refresh($)
        const isFull = ((await read($, reading)).context ?? 100) >= contextAt
        if (isFull) {
          $.ui.toast(wait ? 'session-meter: compacting' : 'session-meter: compacting, then continuing')
          own.isRunning = true
          const skip = await compact($, job, isRepl, contextAt)
          own.isRunning = false
          if (await isOver()) return result
          // The terminal compacts only between turns, and a message typed during this one has started the next. The reset then
          // runs at the end of that turn.
          if (skip !== undefined && TURN_RUNS.test(skip)) {
            isDeferred = true
            const { needsText: _shown, ...rest } = job
            await update($, pending, later => later ?? rest)
            $.ui.toast('session-meter: another turn goes first; the compaction follows it')
            return result
          }
          if (skip !== undefined) {
            await notRun(skip)
            $.ui.toast(`session-meter: compaction skipped: ${skip}`)
            return result
          }
        }
        const done = isFull ? 'session-meter compacted the conversation' : 'The conversation was compacted'
        const before = `${done} before this message.`
        const carried = `${before} Its next step was: ${job.next}\nHandle this message first, then go on with that step if it still applies.`
        if (wait) {
          if (job.next) await hold($, { text: job.wait ? `${before} You asked to remember, if it still applies: ${job.next}` : carried })
          $.ui.toast(`session-meter: compacted; ${isLimited ? WAITING : 'waiting for you'}`)
        } else {
          const go = own.typed.length > 0 ? 'The user may have written since you left this step. If it still applies, continue' : 'Continue'
          step = { alone: `${done}. ${go}: ${job.next}`, carried }
        }
      } else {
        const cwd = await $.session.cwd()
        saved = await saveHandoff($, job.handoff, cwd)
        $.ui.toast(`session-meter: clearing; handoff saved to ${saved}`)
        own.fired = await read($, fired)
        const count = await read($, continues)
        own.isRunning = true
        const { text: said } = await $.command.run({ command: 'clear' })
        own.isRunning = false
        if (!(await isOver())) throw new Error(said || 'the conversation was not cleared')
        const texts = own.typed.filter(t => t.isRead && t.text).map(t => t.text)
        const typed = texts.length > 0 ? `\n\nIn the turn that wrote the handoff, and until the clear, the user also wrote the following. It may already have been answered in the old conversation, so check the files for what it changed:\n${texts.join('\n')}` : ''
        // A clear puts the shell back in the project folder. The message sent right after it reaches the model before the
        // working directory does (Claude Code 2.1.354), so it names the folder: a model that saw only paths under home
        // wrote its files there.
        const root = await $.session.root()
        const text = `session-meter cleared the previous conversation. The work goes on in the working directory ${root}.${cwd === root ? '' : ` The old conversation last worked in ${cwd}.`} Its handoff, also saved to ${saved}:\n\n${job.handoff}${typed}`
        step = { alone: text, carried: text }
        // The host empties every plugin's $.state once a session ends, a /clear's included, so these are written in the
        // conversation it started. The account's usage does not change with a clear, so a usage level already noted stays
        // noted. The context starts over.
        await update($, continues, () => (own.typed.length > 0 ? 0 : count))
        await update($, fired, ids => [...new Set([...ids, ...own.fired.filter(id => !id.startsWith('context:'))])])
      }
      await update($, held, list => list.filter(h => !h.isNotRun))
      if (step) {
        sent.add(step.alone)
        await sendStep($, step)
      }
    } catch (err) {
      if (!(await isOver())) await notRun(String(err))
      $.ui.toast(`session-meter: ${job.mode} failed: ${String(err)}${saved ? `; handoff saved to ${saved}` : ''}`)
    } finally {
      own.isRunning = false
      if (!isDeferred && asked === own) asked = undefined
    }
    return result
  })

  on('tool.call', async ($, e, next) => {
    // The main thread owns the reset. Only a command that can commit, and only where the tool exists, pays for the git calls.
    const isMain = e.agentId === undefined && e.tool !== RESET_TOOL
    const commit = isMain && commitNudge && live !== 'suggest' && e.tool === 'Bash' && commitPlaces(e.command).length > 0 ? e.command : undefined
    const isCommit = commit !== undefined
    const places = isCommit ? await headsBefore($, commit).catch(() => []) : []
    const at = await $.clock.now()
    const id = e.tool_use_id ?? `${e.tool}:${at}`
    const entry: MeterTool = { id, name: toolName(e.tool), target: target(e as unknown as Record<string, unknown>), sub: e.agentId !== undefined, at }
    await update($, tools, list => [entry, ...list.filter(t => t.id !== id)].slice(0, KEEP))
    let ok = false
    let result: Awaited<ReturnType<typeof next>>
    try {
      result = await next(e)
      ok = result.deny === undefined && !result.isError
    } finally {
      const ms = (await $.clock.now()) - at
      await update($, tools, list => list.map(t => (t.id === id ? { ...t, ms, ok } : t)))
    }
    // A commit can land in a command that then fails, such as one whose push is refused.
    if (!isMain || result.deny !== undefined || (result.isError && !isCommit)) return result
    // A failed lookup leaves the result as it was.
    const added = await textAfterCall($, { isCommit, isError: result.isError === true, places, output: result.result, contextAt, thresholds, live }).catch(() => undefined)
    return added === undefined ? result : { ...result, context: [...(result.context ?? []), added] }
  })

  on('turn.step', async function* ($, e, next) {
    const at = await $.clock.now()
    const isMain = e.agentId === undefined
    if (isMain && e.index === 0) {
      isTextShown = false
      typedInTurn = []
    }
    const stream = next(e)
    // Read per chunk, not from the result: the engine can start a tool call before the step's result returns.
    for await (const chunk of stream) {
      const isText = chunk.kind === 'text' && chunk.text.trim() !== ''
      if (isMain && (isText || chunk.kind === 'tool')) unread = undefined
      if (isMain && isText) isTextShown = true
      yield chunk
    }
    const result = await stream.result
    const usage = result.usage
    if (usage) {
      try {
        const ms = (await $.clock.now()) - at
        const agent = await agentLabel($, e.agentId)
        const input = usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens
        const row = { at, agent, input, cached: usage.cache_read_input_tokens, output: usage.output_tokens, ms, model: usage.model }
        await update($, requests, list => [row, ...list].slice(0, KEEP))
      } catch {
        // The log is a convenience: a failed write must never break the model's response.
      }
    }
    return result
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const b = await read($, breakdown)
    const r = await read($, reading)
    const turns = await read($, history)
    const list = await read($, samples)
    const sent = await read($, notes)
    const calls = await read($, tools)
    const asks = await read($, requests)
    const now = await $.clock.now()
    const w = Math.max(28, e.props.bodyColumns - 1)
    const inner = w - 6
    const isGrid = e.surface === 'terminal'
    if (!b) return <Text dimColor>Waiting for the first context reading.</Text>

    const draw = (row: Row, width: number) =>
      fit(row, width).map((s, j) => <Text key={String(j)} color={s.c} dimColor={s.d} bold={s.b}>{s.t}</Text>)
    // A row as a flex line, for surfaces that draw text in a proportional font.
    const items = (row: Row) =>
      row.map((s, j) => {
        if ('group' in s) return <Box flexGrow={1} width={0} alignItems="center">{items(s.group)}</Box>
        if ('cells' in s) {
          // The engine takes a flexGrow up to 10000, so parts are weighed per thousand.
          const total = Math.max(1, s.parts.reduce((n, p) => n + p.n, 0))
          return <Box flexGrow={1} height={0.5}>{s.parts.map(p => <Box flexGrow={(p.n / total) * 1000} backgroundColor={p.c ?? TRACK} />)}</Box>
        }
        if ('spark' in s)
          return (
            <Box flexGrow={1} height={2} alignItems="flex-end">
              {s.spark.map(v => <Box flexGrow={1} height={`${Math.max(1, Math.round((Math.min(v, s.max) / Math.max(1, s.max)) * 100))}%`} backgroundColor={s.c} />)}
            </Box>
          )
        // As on the grid, a spacer keeps at least a cell, so a cut name never runs into the number after it.
        if (s.fill) return <Box flexGrow={1} minWidth={1} />
        const text = <Text key={String(j)} color={s.c} dimColor={s.d} bold={s.b} wrap="truncate-end">{!s.w ? s.t : s.right ? s.t.trim() : s.t.trimEnd()}</Text>
        return s.w || s.keep ? <Box width={s.w} flexShrink={0} justifyContent={s.right ? 'flex-end' : 'flex-start'}>{text}</Box> : text
      })
    const line = (row: Row) => (row.length ? <Box alignItems="center">{items(row)}</Box> : <Box height={0.5} />)
    const frame = (title: string, tone: string, rows: Row[], right = '') => {
      if (!isGrid)
        return (
          <Box flexDirection="column" marginTop={2} borderStyle="round" borderColor={tone} borderDimColor>
            <Box marginBottom={1}>
              <Box flexShrink={0}>
                <Text color={tone} bold>{title}</Text>
              </Box>
              <Box flexGrow={1} minWidth={1} />
              {right ? <Text dimColor wrap="truncate-end">{right}</Text> : null}
            </Box>
            {rows.map(line)}
          </Box>
        )
      const rule = Math.max(0, w - 6 - title.length - (right ? right.length + 2 : 0))
      return (
        <Box key={title} flexDirection="column" marginTop={1}>
          <Text>
            <Text color={tone} dimColor>╭─ </Text>
            <Text color={tone} bold>{title}</Text>
            <Text color={tone} dimColor> {'─'.repeat(rule)}</Text>
            {right ? <Text dimColor> {right} </Text> : null}
            <Text color={tone} dimColor>─╮</Text>
          </Text>
          {rows.map((row, i) => (
            <Text key={String(i)}>
              <Text color={tone} dimColor>│  </Text>
              {draw(row, inner)}
              <Text color={tone} dimColor>  │</Text>
            </Text>
          ))}
          <Text color={tone} dimColor>╰{'─'.repeat(w - 2)}╯</Text>
        </Box>
      )
    }

    // Context: one stacked bar of what fills it, the compaction mark, a legend, the size over turns, the heaviest items.
    const used = b.categories.filter(c => c.kind === 'used' && c.tokens > 0)
    const bar: Seg[] = used.map(c => ({ t: '█'.repeat(cells(c.tokens, b.window, inner)), c: c.color }))
    const filled = width(bar)
    const mark = b.threshold === undefined ? -1 : Math.min(inner - 1, cells(b.threshold, b.window, inner))
    for (let i = filled; i < inner; i++) bar.push(i === mark ? { t: '┊', c: 'warning' } : { t: '·', d: true, c: mark >= 0 && i > mark ? 'error' : undefined })
    // Real bars mark the compaction point by tinting the room past it.
    const usedTokens = used.reduce((n, c) => n + c.tokens, 0)
    const free = Math.max(0, (b.threshold ?? b.window) - usedTokens)
    const parts = [...used.map(c => ({ n: c.tokens, c: c.color })), { n: free }, { n: Math.max(0, b.window - usedTokens - free), c: 'diffRemovedDimmed' }]
    // The legend is a two-column grid, names left and counts right-aligned in each column.
    const colW = Math.floor((inner - 3) / 2)
    const keys = [
      ...used.map(c => ({ mark: '■', c: c.color, name: c.name, n: tokens(c.tokens) })),
      ...(b.threshold === undefined ? [] : [{ mark: isGrid ? '┊' : '■', c: isGrid ? 'warning' : 'diffRemovedDimmed', name: 'compacts at', n: tokens(b.threshold) }]),
    ]
    const key = (k: (typeof keys)[number]): Row =>
      spread([{ t: `${k.mark} `, c: k.c, keep: true }, { t: isGrid ? k.name.slice(0, colW - k.n.length - 3) : k.name }], [{ t: k.n, d: true, keep: true }], colW)
    const legend: Row[] = []
    for (let i = 0; i < keys.length; i += 2) {
      const [a, z] = [keys[i], keys[i + 1]]
      if (a) legend.push([{ group: key(a) }, ...(z ? [{ t: '   ' }, { group: key(z) }] : [{ group: [] }])])
    }
    const last = turns.at(-1)
    const prev = turns.at(-2)
    const delta = last !== undefined && prev !== undefined ? last - prev : undefined
    const chartCols = inner - 12
    const chart = turns.length < 2 ? [] : braille(turns, b.window, chartCols, 2)
    const change: Seg = { t: `${delta !== undefined && delta >= 0 ? '+' : '-'}${tokens(Math.abs(delta ?? 0))}`, b: true }
    const contextRows: Row[] = [
      spread([{ t: tokens(b.tokens), b: true, keep: true }, { t: ` of ${tokens(b.window)}`, d: true }], [{ t: `${Math.round(b.percent)}%`, c: zone(b.percent), b: true, keep: true }], inner),
      [],
      [{ cells: bar, parts }],
      [],
      ...legend,
      [],
      ...(!chart.length
        ? [[{ t: 'Size over turns shows after two turns.', d: true }]]
        : isGrid
          ? [
              [{ t: chart[0] ?? '', c: 'suggestion' }, { t: '  ' }, change],
              [{ t: chart[1] ?? '', c: 'suggestion' }, { t: '  last turn', d: true }],
            ]
          : [[{ spark: turns.slice(-chartCols * 2), max: b.window, c: 'suggestion' }, { t: '  ' }, change, { t: '  last turn', d: true }]]),
      ...(b.heaviest.length ? [[] as Row, ...b.heaviest.map(item => spread([{ t: '▸ ', d: true }, { t: item.name }], [{ t: tokens(item.tokens), d: true, keep: true }], inner))] : []),
    ]

    // Limits: each window's meter, its reset, and whether the current pace lasts until then.
    const limitRows: Row[] = []
    const tones: string[] = []
    const glance: Row = [{ t: 'ctx ', d: true }, { t: `${Math.round(b.percent)}%`, c: zone(b.percent), b: true, keep: true }]
    for (const win of WINDOWS) {
      const limit = r.limits.find(l => l.kind === win.kind)
      if (!limit) continue
      const p = pace(list, win.kind, now)
      const tone = limit.percentUsed >= 80 || (p.kind === 'full' && p.inMs < 3_600_000) ? 'error' : p.kind === 'full' ? 'warning' : 'success'
      tones.push(tone)
      const pct = `${Math.round(limit.percentUsed)}%`.padStart(4)
      const reset = `↻${duration(resetsIn(limit.resetsAt, now))}`.padEnd(7)
      if (limitRows.length) limitRows.push([])
      limitRows.push([
        { t: `${win.label} `, b: true, w: 3 },
        { cells: [{ t: '▕', d: true }, ...meter(limit.percentUsed, inner - 18), { t: '▏', d: true }], parts: zoneParts(limit.percentUsed) },
        { t: ` ${pct} `, c: tone, b: true, w: 6, right: true },
        { t: reset, d: true, w: 8, right: true },
      ])
      // The pace line starts under the meter: three cells on the grid, the label's column elsewhere.
      const under: Seg = isGrid ? { t: '   ' } : { t: '', w: 3 }
      limitRows.push(
        p.kind === 'measuring'
          ? [under, { t: 'measuring pace…', d: true }]
          : p.kind === 'full'
            ? [under, { t: `full in ~${duration(p.inMs)} at this pace`, c: tone }]
            : [under, { t: 'lasts until the reset at this pace', d: true }],
      )
      glance.push({ t: `   ${win.label} `, d: true }, { t: `${Math.round(limit.percentUsed)}%`, c: tone, b: true, keep: true })
    }
    // toTimeString starts with the local HH:MM:SS.
    const hhmm = (ms: number) => new Date(ms).toTimeString().slice(0, 5)
    if (sent.length) limitRows.push([], ...sent.map(n => [{ t: `${hhmm(n.at)} `, d: true, keep: true }, { t: `note sent: ${n.text}` }]))
    const limitTone = tones.includes('error') ? 'error' : tones.includes('warning') ? 'warning' : 'success'

    // Tools and Requests share the rows left below; each keeps at least three.
    // The top padding and glance row, each frame's two borders and top margin, and the Requests column header.
    const fixed = 2 + (contextRows.length + 3) + (limitRows.length ? limitRows.length + 3 : 0) + 3 + 4
    const left = Math.max(6, e.props.scroll.bodyRows - fixed)
    const toolCount = Math.max(3, Math.ceil(left / 2))
    const askCount = Math.max(3, left - toolCount)

    const shown = [...calls.filter(t => t.ok === undefined), ...calls.filter(t => t.ok !== undefined)].slice(0, toolCount)
    const running = calls.filter(t => t.ok === undefined).length
    const toolRows: Row[] = shown.length
      ? shown.map(t => {
          const icon = t.ok === undefined ? { t: '◌', c: 'warning' } : t.ok ? { t: '✓', c: 'success' } : { t: '✗', c: 'error' }
          const time = t.ms === undefined ? '…' : elapsed(t.ms)
          // Off the grid the surface cuts the target, and the time never gives way.
          return spread(
            [{ ...icon, keep: true }, { t: ` ${(t.sub ? `↳${t.name}` : t.name).padEnd(7)} `, b: !t.sub, d: t.sub, w: 11 }, { t: isGrid ? t.target.slice(0, inner - 16) : t.target, d: true }],
            [{ t: time, d: true, keep: true }],
            inner,
          )
        })
      : [[{ t: 'No tool calls yet.', d: true }]]
    const toolTone = shown.find(t => t.ok !== undefined)?.ok === false ? 'error' : 'success'

    // A right-aligned column n wide.
    const num = (t: string, n: number, s: Omit<Seg, 't'> = {}): Seg => ({ ...s, t: t.padStart(n), w: n, right: true })
    // The loop column; off the grid it gives way, so the four numbers stay inside a narrow pane.
    const loop = (s: Seg): Row => (isGrid ? [s] : [{ ...s, t: s.t.trimEnd(), w: undefined }, { t: '', fill: true }])
    const askRows: Row[] = asks.length
      ? [
          [...loop({ t: 'loop'.padEnd(10), d: true, w: 10 }), num('in', 6, { d: true }), num('out', 6, { d: true }), num('cache', 7, { d: true }), num('time', 7, { d: true })],
          ...asks.slice(0, askCount).map(q => {
            const hit = q.input ? Math.round((q.cached / q.input) * 100) : 0
            const cacheTone = hit < 20 ? 'error' : hit < 50 ? 'warning' : undefined
            return [
              ...loop({ t: isGrid ? q.agent.padEnd(10).slice(0, 10) : q.agent, b: q.agent === 'main', d: q.agent !== 'main', w: 10 }),
              num(tokens(q.input), 6),
              num(tokens(q.output), 6),
              num(`${hit}%`, 7, { c: cacheTone, d: cacheTone === undefined }),
              num(elapsed(q.ms), 7, { d: true }),
            ]
          }),
        ]
      : [[{ t: 'No model requests yet.', d: true }]]
    const lastHit = asks[0] && asks[0].input ? asks[0].cached / asks[0].input : 1
    const model = asks[0]?.model.replace(/^claude-/, '') ?? ''

    return (
      <Box flexDirection="column" paddingTop={1}>
        {isGrid ? <Text>{draw(glance, w - 3)}</Text> : line(glance)}
        {frame('Context', zone(b.percent), contextRows)}
        {limitRows.length ? frame('Limits', limitTone, limitRows) : null}
        {frame('Tools', toolTone, toolRows, running ? `${running} running` : '')}
        {frame('Requests', lastHit < 0.5 ? 'warning' : 'success', askRows, model)}
      </Box>
    )
  })
}
