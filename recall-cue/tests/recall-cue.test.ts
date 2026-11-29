import type { FsEntry, PromptOrigin } from 'claude-code'
import { expect, mock, test, type TestBody } from 'claude-code/testing'
import { build, pick, rank } from '../hooks/register'

// A home folder no real account's path looks like.
const HOME = '/h'
const MEMORY = `${HOME}/.claude/projects/p/memory`
const NOTES = `${HOME}/notes`
const entry = (name: string, kind: FsEntry['kind'] = 'file', isLink = false): FsEntry => ({ name, kind, size: 0, mtimeMs: 1, isLink })
const TREE: Record<string, FsEntry[]> = {
  [MEMORY]: [entry('MEMORY.md'), entry('book-club.md'), entry('backup-job.md'), entry('release-flow.md')],
  [NOTES]: [entry('INDEX.md'), entry('garden', 'dir'), entry('.trash', 'dir'), entry('loop', 'other', true), entry('shared.md', 'other', true)],
  [`${NOTES}/garden`]: [entry('tomatoes.md')],
}
const FILES: Record<string, string> = {
  [`${MEMORY}/MEMORY.md`]: '- [Book club](book-club.md) — reading list and meeting dates\n- [Backup job](backup-job.md) — what to do after an outage',
  [`${MEMORY}/book-club.md`]: '---\nname: book-club\ndescription: "Reading list and \\"meeting\\" dates for the book club"\n---\nNext one on Friday.',
  [`${MEMORY}/backup-job.md`]: '---\nname: backup-job\ndescription: Restart the backup job after a power cut\n---\n',
  [`${MEMORY}/release-flow.md`]: '---\nname: release-flow\ndescription: Bump the version, then tag\n---\n',
  [`${NOTES}/INDEX.md`]: '# Notes\n- [Tomatoes](garden/tomatoes.md): planting and watering schedule\n',
  [`${NOTES}/garden/tomatoes.md`]: '# Tomatoes\nWater every second day.',
  [`${NOTES}/shared.md`]: '# Shared\n',
}

// A home with an auto-memory folder and a notes folder; each submit answers the context the hooks attached.
function setUp(...[$, on]: Parameters<TestBody>) {
  const lists: string[] = []
  const reads: string[] = []
  mock.env(on, { HOME })
  on('session.usage', () => ({
    value: { startedAt: 0, context: { window: 200_000, percent: 20, breakdown: { memoryFiles: [{ path: `${MEMORY}/MEMORY.md`, type: 'AutoMem', tokens: 90 }] } }, rateLimits: [] },
  }) as never)
  // On Windows the engine hands fs events the native form of a path (a drive letter and backslashes), so the fake disk keys by the POSIX form.
  const at = (path: string) => path.replace(/^[A-Za-z]:(?=[\\/])/, '').replace(/\\/g, '/')
  on('fs.list', (_$, e) => (lists.push(at(e.path)), TREE[at(e.path)] ? { value: TREE[at(e.path)]! } : { deny: 'ENOENT' }))
  on('fs.stat', (_$, e) => (at(e.path) in FILES ? { value: { kind: 'file' as const, size: 0, mtimeMs: 1, isLink: true } } : { deny: 'ENOENT' }))
  on('fs.read', (_$, e) => (reads.push(at(e.path)), at(e.path) in FILES ? { value: FILES[at(e.path)]! } : { deny: 'ENOENT' }))
  on('prompt.submit', (_$, e) => ({ text: e.text, context: e.context }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('tool.call', () => ({ result: { stdout: 'ok' } }) as never)
  const logs: string[] = []
  on('ui.log', (_$, e) => (logs.push(String((e as { text?: unknown }).text)), { value: undefined }) as never)
  const call = async (agentId?: string) =>
    ((await $.tool.call({ tool: 'Bash', command: 'ls', ...(agentId ? { agentId } : {}) } as never)) as { context?: readonly string[] }).context
  // The prompt itself never carries the hint, since the desktop app draws a prompt's context under it; the turn's next tool result does.
  const submit = async (text: string, origin: PromptOrigin = { kind: 'composer' }, extra = {}) => {
    expect((await $.prompt.submit({ text, wait: false, origin, ...extra })).context).toBeUndefined()
    return call()
  }
  return { lists, reads, submit, call, logs }
}

test('a prompt that fits a memory note hints it once per session', async ($, on) => {
  const { lists, reads, submit, logs } = setUp($, on)

  const first = await submit('any news on the reading list for the book club?')
  // A failed lookup is logged, never silent.
  expect(logs).toEqual([])
  // The auto-memory folder comes from the engine's usage answer and is listed and read.
  expect(lists).toContain(MEMORY)
  expect(reads).toContain(`${MEMORY}/book-club.md`)
  expect(first).toEqual([
    `Related memories (recall-cue; weigh them, they may be stale or disagree with the prompt):\n- ${MEMORY}/book-club.md: Reading list and "meeting" dates for the book club`,
  ])
  const read = reads.length
  expect(await submit('any news on the reading list for the book club?')).toBeUndefined()
  // Files whose time did not change are not read again.
  expect(reads).toHaveLength(read)
  expect(await submit('make me a coffee')).toBeUndefined()
  // One shared word is not enough.
  expect(await submit('restart the dev server')).toBeUndefined()

  await $.session.end({ reason: 'clear', sessionId: 's', resume: { id: 's' } })
  expect((await submit('reading list for the book club', { kind: 'sdk' }))?.[0]).toContain('book-club.md')
})

test('the hint rides only the next main-loop tool result, never a subagent call or a later one', async (...args) => {
  const { call } = setUp(...args)
  const args0 = args[0]
  expect((await args0.prompt.submit({ text: 'any news on the reading list for the book club?', wait: false, origin: { kind: 'composer' } })).context).toBeUndefined()
  expect(await call('sub-1')).toBeUndefined()
  expect((await call())?.[0]).toContain('book-club.md')
  expect(await call()).toBeUndefined()
})

test('a hint no tool call took is dropped at the next prompt and can come again', async (...args) => {
  const { submit } = setUp(...args)
  const $ = args[0]
  // Answered without a tool: the hint never reached the agent.
  await $.prompt.submit({ text: 'any news on the reading list for the book club?', wait: false, origin: { kind: 'composer' } })
  expect(await submit('make me a coffee')).toBeUndefined()
  expect((await submit('reading list for the book club'))?.[0]).toContain('book-club.md')
})

test('a note revised at the same path is hinted again, once per version', async (...args) => {
  const { submit } = setUp(...args)
  const path = `${MEMORY}/book-club.md`
  const before = FILES[path]!
  const at = TREE[MEMORY]!.findIndex(e => e.name === 'book-club.md')
  try {
    expect((await submit('any news on the reading list for the book club?'))?.[0]).toContain('book-club.md')
    expect(await submit('any news on the reading list for the book club?')).toBeUndefined()
    FILES[path] = '---\nname: book-club\ndescription: "Reading list moved: the book club now meets on Mondays"\n---\n'
    TREE[MEMORY]![at] = { ...TREE[MEMORY]![at]!, mtimeMs: 2 }
    expect((await submit('reading list for the book club'))?.[0]).toContain('now meets on Mondays')
    expect(await submit('reading list for the book club')).toBeUndefined()
  } finally {
    FILES[path] = before
    TREE[MEMORY]![at] = { ...TREE[MEMORY]![at]!, mtimeMs: 1 }
  }
})

test('commands, hidden prompts, other plugins and quoted words get no hint', async (...args) => {
  const { submit } = setUp(...args)
  const text = 'reading list for the book club'
  expect(await submit(text, { kind: 'composer' }, { command: { name: 'review', args: text } })).toBeUndefined()
  expect(await submit(text, { kind: 'composer' }, { isMeta: true })).toBeUndefined()
  expect(await submit(text, { kind: 'plugin', name: 'other' } as never)).toBeUndefined()
  // Either part alone would match the note.
  expect(await submit('<!-- book club -->\n> reading list\nis that so?')).toBeUndefined()
  // Without extraFolders only the memory folder is read.
  expect(await submit('when should I water the tomatoes?')).toBeUndefined()
})

test('filler words alone never pick a note', () => {
  const note = (name: string, description: string) => ({ path: `/m/${name}.md`, rel: `${name}.md`, text: `---\nname: ${name}\ndescription: ${description}\n---\n` })
  const notes = build([
    note('team-chat-language', "The team wants all chat replies in English so everyone understands. Shipped documents may stay in the customer's language."),
    note('review-depth', 'Risky changes get a careful review: the hardest thinking happens before merge, while bulk renames get a light pass.'),
    note('book-club', 'Reading list and meeting dates for the book club'),
    note('backup-job', 'Restart the backup job after a power cut'),
  ])
  // Each shares one real word and one filler word (want and wants, think and thinking) with its prompt.
  expect(pick('Is it working as intended? I want it to run silently, without anything in the chat', notes, new Set())).toEqual([])
  expect(pick('What do you think? Is it too bulky?', notes, new Set())).toEqual([])
  // A real match still comes through.
  expect(pick('any news on the reading list for the book club?', notes, new Set()).map(n => n.path)).toEqual(['/m/book-club.md'])
})

test('a prompt word weighs as much in a note that holds it only as a stem', () => {
  const note = (name: string, description: string) => ({ path: `/m/${name}.md`, rel: `${name}.md`, text: `---\ndescription: ${description}\n---\n` })
  const notes = build([note('timer', 'Session timer'), note('export', 'Session export'), note('sharing', 'Session sharing'), note('footer', 'SessionMode badge'), note('theme', 'Theme colors')])
  const score = (rel: string) => rank('session', notes).find(r => r.note.path === `/m/${rel}.md`)!.score
  expect(score('footer')).toBe(score('timer'))
  expect(score('footer')).toBeLessThan(0.2)
})

test('extraFolders adds a notes folder, and an index line says what a note is about', { options: { extraFolders: ' ~/notes/ , ' } }, async (...args) => {
  const { lists, reads, submit } = setUp(...args)
  const got = await submit('when should I water the tomatoes?')
  expect(lists).toContain(NOTES)
  expect(got?.[0]).toContain(`- ${NOTES}/garden/tomatoes.md: Tomatoes planting and watering schedule`)
  // A linked file is read; a linked folder and a dot folder are not entered.
  expect(reads).toContain(`${NOTES}/shared.md`)
  expect(lists).not.toContain(`${NOTES}/loop`)
  expect(lists).not.toContain(`${NOTES}/.trash`)
})
