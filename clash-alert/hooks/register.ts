import type { EngineInterface, PromptSubmitInput, Register, ToolCallInput } from 'claude-code'

const PREFIX = 'session:'
export const WINDOW_MS = 60 * 60_000
export const STALE_MS = 24 * 60 * 60_000
const MAX_LABEL = 40
const TOAST_MS = 8_000
// The tools that edit a file, and the input field that names it.
const EDITS = new Map([
  ['Edit', 'file_path'],
  ['Write', 'file_path'],
  ['NotebookEdit', 'notebook_path'],
])
// Typed at the terminal, over Remote Control, or in an SDK host such as the desktop app (see recall-cue).
const USER_ORIGINS = new Set(['composer', 'bridge', 'sdk'])
// A `!` shell command from the desktop app arrives as a prompt in this markup; it names no task.
const SHELL = /^\s*<bash-input>/
// A relative path is a different file in each session's folder.
const ABSOLUTE = /^(?:\/|[A-Za-z]:[\\/])/

// What one session keeps under its own key: its first prompt, its folder, the time of its last edit, and when it edited each file.
export type Entry = { label: string; cwd: string; at: number; files: Record<string, number> }
type Other = { id: string; entry: Entry }
export type Clash = { id: string; path: string; editedAt: number; label: string; cwd: string }

export function parseEntry(value: unknown): Entry | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { label, cwd, at, files } = value as Record<string, unknown>
  if (typeof at !== 'number' || typeof files !== 'object' || files === null) return undefined
  return { label: typeof label === 'string' ? label : '', cwd: typeof cwd === 'string' ? cwd : '', at, files: files as Record<string, number> }
}

// A session that crashed never deletes its key.
export const isStale = (entry: Entry, now: number) => now - entry.at > STALE_MS

// An edit older than the window can never warn, so it is not kept.
export const recentFiles = (files: Record<string, number>, now: number) =>
  Object.fromEntries(Object.entries(files).filter(([, editedAt]) => typeof editedAt === 'number' && now - editedAt <= WINDOW_MS))

// Each other session's edit of `path` within the window, newest first.
export function findClashes(others: readonly Other[], path: string, now: number): Clash[] {
  const found: Clash[] = []
  for (const { id, entry } of others) {
    const editedAt = entry.files[path]
    if (typeof editedAt === 'number' && now - editedAt <= WINDOW_MS) found.push({ id, path, editedAt, label: entry.label, cwd: entry.cwd })
  }
  return found.sort((a, b) => b.editedAt - a.editedAt)
}

const lastName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? ''
const ago = (ms: number) => (ms < 60_000 ? 'just now' : `${Math.floor(ms / 60_000)} min ago`)

// The note arrives with the result of the edit, so a successful edit is already in the file.
export function noteText(clashes: readonly Clash[], now: number, isFailed: boolean) {
  const edits = clashes.map((c, i) => {
    const folder = lastName(c.cwd)
    const who = c.label ? 'another Claude Code session' : `another Claude Code session${folder ? ` in ${folder}` : ''}`
    const prompt = c.label ? ` (its first prompt: "${c.label}")` : ''
    return `${who} edited ${i === 0 ? c.path : 'it'} ${ago(now - c.editedAt)}${prompt}`
  })
  const changes = clashes.length > 1 ? "those sessions' changes" : "that session's changes"
  const advice = isFailed
    ? `Read the file again before you edit it, and keep ${changes} unless the user asks otherwise.`
    : `Your edit went through. Read the file again, and if your edit removed any of ${changes}, put them back unless the user asks otherwise.`
  return `clash-alert: ${edits.join(', and ')}. ${advice}`
}

export function toastText(c: Clash, now: number) {
  const who = c.label || lastName(c.cwd)
  return `${lastName(c.path)} was also edited ${ago(now - c.editedAt)} in another session${who ? `: ${who}` : ''}`
}

// The first line of the first prompt, masked and then cut: a cut before masking could leave half a key that no rule matches.
// A cut by code point never splits a surrogate pair.
export async function makeLabel(line: string, redact: (text: string) => Promise<string>) {
  const masked = (await redact(line).catch(() => '')).replace(/\s+/g, ' ').trim()
  const chars = [...masked]
  return chars.length > MAX_LABEL ? `${chars.slice(0, MAX_LABEL - 1).join('')}…` : masked
}

// The prompt waits for the label, and a paste can hold anything: the code below reads each character of this start a few times at most.
const MAX_SCAN = 100_000
// What opens a block that the app adds: a comment such as the desktop's "<!-- reply 1 -->", a paste, a reminder, or the file open in the IDE.
const ADDED = /<!--|<(pasted_content|system-reminder|ide_\w+)\b/g
// A tag, with its name when it is an opening one. It ends at the next < at the latest, so a failed match reads no further.
const TAG = /<(?:\/[a-z][\w:.-]*|([a-z][\w:.-]*)(?:[\s/](?:"[^"<>]*"|'[^'<>]*'|[^"'<>])*)?)>/iy

// The line without the tags around it: one that has the line to itself, and one that the line closes again at its end.
function typedPart(line: string) {
  let from = 0
  let to = line.length
  const isSpace = (at: number) => /\s/.test(line.charAt(at))
  // Where each name is first closed. A tag that is closed before the end of the line is part of the text.
  let closers: Map<string, number> | undefined
  for (;;) {
    while (from < to && isSpace(from)) from++
    while (to > from && isSpace(to - 1)) to--
    TAG.lastIndex = from
    const tag = TAG.exec(line)
    if (!tag) break
    if (TAG.lastIndex === to) return ''
    if (!closers) {
      closers = new Map()
      for (const m of line.matchAll(/<\/([a-z][\w:.-]*)>/gi)) if (!closers.has(m[1]!)) closers.set(m[1]!, m.index)
    }
    const name = tag[1]
    const close = name === undefined ? undefined : closers.get(name)
    if (close === undefined || close + name!.length + 3 !== to) break
    from += tag[0].length
    to = close
  }
  return line.slice(from, to)
}

export function firstLine(text: string) {
  // The cut falls between lines, so no line ends in half a key.
  const lineEnd = text.length > MAX_SCAN ? text.lastIndexOf('\n', MAX_SCAN) : -1
  const start = text.slice(0, lineEnd > 0 ? lineEnd : MAX_SCAN)
  for (let at = 0; at < start.length; ) {
    ADDED.lastIndex = at
    const block = ADDED.exec(start)
    for (const line of start.slice(at, block?.index).split('\n')) {
      const typed = typedPart(line)
      if (typed) return typed
    }
    if (!block) break
    // A block that is not closed runs to the end: what follows its start may be a paste.
    const close = start.indexOf(block[1] ? `</${block[1]}` : '-->', ADDED.lastIndex)
    const end = close < 0 ? -1 : start.indexOf('>', close)
    if (end < 0) break
    at = end + 1
  }
  return ''
}

const isTyped = (e: PromptSubmitInput) => !e.command && !e.isMeta && USER_ORIGINS.has(e.origin.kind) && !SHELL.test(e.text)

export function editedPath(e: ToolCallInput) {
  const field = EDITS.get(e.tool)
  const path = field && (e as unknown as Record<string, unknown>)[field]
  return typeof path === 'string' && ABSOLUTE.test(path) ? path : undefined
}

// The other sessions' entries, minus the ones that went stale, which are deleted. A rejected `keys` reaches the caller; a key that cannot be read is skipped.
async function readOthers($: EngineInterface, ownId: string, now: number) {
  const keys = (await $.store.keys()).filter(key => key.startsWith(PREFIX) && key !== PREFIX + ownId)
  const read = await Promise.all(
    keys.map(async (key): Promise<Other | undefined> => {
      const entry = parseEntry(await $.store.get(key).catch(() => undefined))
      if (!entry) return undefined
      if (isStale(entry, now)) return void (await $.store.delete(key).catch(() => undefined))
      return { id: key.slice(PREFIX.length), entry }
    }),
  )
  return read.filter((other): other is Other => other !== undefined)
}

type State = { labelled: boolean; label: string; files: Record<string, number>; warned: Set<string>; toasted: Set<string>; seeding?: Promise<void> }

// A reload starts this module afresh in a running session. Before its first label or record, once per session, what the own key holds
// comes back: the label, and the edits that still count. What this instance already has wins, and a store that cannot be read changes nothing.
function seeded($: EngineInterface, state: State) {
  state.seeding ??= (async () => {
    try {
      const [id, now] = await Promise.all([$.session.id(), $.clock.now()])
      const stored = parseEntry(await $.store.get(PREFIX + id))
      if (!stored) return
      if (!state.labelled && stored.label) {
        state.label = stored.label
        state.labelled = true
      }
      state.files = { ...recentFiles(stored.files, now), ...state.files }
    } catch {
      // The state stays as it is.
    }
  })()
  return state.seeding
}

async function record($: EngineInterface, state: State, id: string, path: string, now: number) {
  state.files = { ...recentFiles(state.files, now), [path]: now }
  const entry: Entry = { label: state.label, cwd: await $.session.cwd(), at: now, files: state.files }
  await $.store.set(PREFIX + id, entry)
}

export const register: Register = on => {
  const state: State = { labelled: false, label: '', files: {}, warned: new Set(), toasted: new Set() }

  // The label is set once, from the first prompt the person types.
  on('prompt.submit', async ($, e, next) => {
    const line = !state.labelled && isTyped(e) ? firstLine(e.text) : ''
    if (line) {
      await seeded($, state)
      if (!state.labelled) {
        state.labelled = true
        state.label = await makeLabel(line, text => $.session.redact(text))
      }
    }
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const r = await next(e)
    const path = editedPath(e)
    if (path === undefined || r.deny !== undefined) return r
    try {
      const [now, id] = await Promise.all([$.clock.now(), $.session.id()])
      // The own record goes first. Of two sessions that edit at the same moment, the one that reads last then sees the other's.
      if (!r.isError) {
        await seeded($, state)
        await record($, state, id, path, now).catch(() => undefined)
      }

      const warning = (c: Clash) => `${c.id}\n${path}\n${c.editedAt}`
      const others = await readOthers($, id, now).catch(() => [])
      const clashes = findClashes(others, path, now).filter(c => !state.warned.has(warning(c)))
      if (clashes.length === 0) return r
      for (const clash of clashes) {
        // A refused permission is an error too. An edit that did not go through is tried again, and the next try needs the note.
        if (!r.isError) state.warned.add(warning(clash))
        if (state.toasted.has(warning(clash))) continue
        state.toasted.add(warning(clash))
        $.ui.toast(toastText(clash, now), { timeoutMs: TOAST_MS })
      }
      return { ...r, context: [...(r.context ?? []), noteText(clashes, now, r.isError === true)] }
    } catch {
      // A failing store or clock must not break the edit.
      return r
    }
  })

  // /clear ends the session, and the process goes on under a new id with a new first prompt and a key of its own to read back.
  // An unload ends the session for this plugin alone: the session goes on, so its key stays.
  on('session.end', async ($, e, next) => {
    if (e.reason !== 'unload') await $.store.delete(PREFIX + e.sessionId).catch(() => undefined)
    state.labelled = false
    state.label = ''
    state.files = {}
    state.warned.clear()
    state.toasted.clear()
    state.seeding = undefined
    return next(e)
  })
}
