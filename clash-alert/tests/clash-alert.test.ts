import type { On, PromptOrigin, SessionEndReason } from 'claude-code'
import { expect, mock, test, type TestBody } from 'claude-code/testing'

import { findClashes, firstLine, isStale, makeLabel, noteText, parseEntry, recentFiles, toastText, type Entry } from '../hooks/register'

const MIN = 60_000
const HOUR = 60 * MIN
const NOW = Date.parse('2026-12-20T12:00:00Z')
const CART = '/work/shop/src/cart.ts'
const USER = '/work/shop/src/user.ts'
const TAIL = "Your edit went through. Read the file again, and if your edit removed any of that session's changes, put them back unless the user asks otherwise."
const FAILED_TAIL = "Read the file again before you edit it, and keep that session's changes unless the user asks otherwise."

const entry = (files: Record<string, number>, extra: Partial<Entry> = {}): Entry => ({
  label: 'Fix the login bug',
  cwd: '/work/shop',
  at: Math.max(...Object.values(files)),
  files,
  ...extra,
})

type StoreCall = 'keys' | 'get' | 'set' | 'delete'

// This session is "me". The tool core under the plugin answers per `result`. The store is a map that the test reads and writes as the other
// sessions would; a call listed in `locked` is refused, as a lock timeout does.
function setup($: Parameters<TestBody>[0], on: On, entries: Record<string, unknown> = {}) {
  const clock = mock.clock(on, { now: NOW })
  const held = new Map(Object.entries(entries))
  const locked = new Set<StoreCall>()
  const reads: string[] = []
  const guard = (call: StoreCall, answer: () => unknown) => (locked.has(call) ? { deny: 'lock timeout' } : { value: answer() })
  on('store.keys', () => guard('keys', () => [...held.keys()]) as never)
  on('store.get', (_$, e) => (reads.push(e.key), guard('get', () => held.get(e.key))) as never)
  on('store.set', (_$, e) => (s.duringSet?.(), guard('set', () => void held.set(e.key, JSON.parse(JSON.stringify(e.value))))) as never)
  on('store.delete', (_$, e) => guard('delete', () => void held.delete(e.key)) as never)

  const call = (tool: string, path: string, agentId?: string) =>
    $.tool.call({ tool, [tool === 'NotebookEdit' ? 'notebook_path' : 'file_path']: path, agentId } as never)
  const s = {
    clock,
    held,
    locked,
    reads,
    result: 'ok' as 'ok' | 'error' | 'deny',
    isRedactFailing: false,
    // What another session does while this one writes its record.
    duringSet: undefined as (() => void) | undefined,
    toasts: [] as string[],
    call,
    edit: (path: string) => call('Edit', path),
    submit: (text: string, origin: PromptOrigin = { kind: 'composer' }, extra: object = {}) => $.prompt.submit({ text, wait: false, origin, ...extra }),
    own: () => held.get('session:me') as Entry | undefined,
    end: (reason: SessionEndReason = 'clear') => $.session.end({ reason, sessionId: 'me', resume: { id: 'me' } }),
  }

  on('session.id', () => ({ value: 'me' }))
  on('session.cwd', () => ({ value: '/work/shop' }))
  on('session.redact', (_$, e) => (s.isRedactFailing ? { deny: 'cannot mask' } : { value: e.text.replaceAll('hunter2', '[REDACTED]') }))
  on('tool.call', () =>
    s.result === 'deny'
      ? { deny: 'not allowed' }
      : s.result === 'error'
        ? { isError: true, result: 'File has been modified since read', text: 'File has been modified since read' }
        : ({ result: 'updated' } as never),
  )
  on('prompt.submit', (_$, e) => ({ text: e.text, context: e.context }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('ui.toast', (_$, e) => (s.toasts.push(e.text), { value: undefined }))
  return s
}

test('an edit of a file that another session just edited carries a note and shows a toast', async ($, on) => {
  const { edit, toasts } = setup($, on, { 'session:other': entry({ [CART]: NOW - 5 * MIN }) })

  expect((await edit(CART)).context).toEqual([
    `clash-alert: another Claude Code session edited ${CART} 5 min ago (its first prompt: "Fix the login bug"). ${TAIL}`,
  ])
  expect(toasts).toEqual(['cart.ts was also edited 5 min ago in another session: Fix the login bug'])
})

test('Write and NotebookEdit warn like Edit, a read does not, and a subagent counts like the main thread', async ($, on) => {
  const NOTEBOOK = '/work/shop/analysis.ipynb'
  const { call, own, toasts } = setup($, on, { 'session:other': entry({ [CART]: NOW - MIN, [NOTEBOOK]: NOW - 2 * MIN, [USER]: NOW - 3 * MIN }) })

  expect((await call('Read', CART)).context).toBeUndefined()
  expect(own()).toBeUndefined()
  expect((await call('Write', CART)).context).toHaveLength(1)
  expect((await call('NotebookEdit', NOTEBOOK)).context).toHaveLength(1)
  expect((await call('Edit', USER, 'agent-1')).context).toHaveLength(1)
  expect(toasts).toHaveLength(3)
  expect(Object.keys(own()!.files)).toEqual([CART, NOTEBOOK, USER])
})

test('an edit older than 60 minutes, or of another file, gets no note', async ($, on) => {
  const { edit, toasts } = setup($, on, { 'session:other': entry({ [CART]: NOW - 61 * MIN, [USER]: NOW - 59 * MIN }) })

  expect((await edit(CART)).context).toBeUndefined()
  expect((await edit('/work/shop/src/other.ts')).context).toBeUndefined()
  expect(toasts).toEqual([])
  expect((await edit(USER)).context?.[0]).toContain('user.ts 59 min ago')
})

test('the same edit of another session warns once, and a newer edit of it warns again', async ($, on) => {
  const { edit, toasts, clock, held } = setup($, on, { 'session:other': entry({ [CART]: NOW - 10 * MIN }) })

  expect((await edit(CART)).context).toHaveLength(1)
  await clock.advance(MIN)
  expect((await edit(CART)).context).toBeUndefined()
  expect(toasts).toHaveLength(1)

  await clock.advance(9 * MIN)
  held.set('session:other', entry({ [CART]: NOW + 9 * MIN }))
  expect((await edit(CART)).context).toEqual([`clash-alert: another Claude Code session edited ${CART} 1 min ago (its first prompt: "Fix the login bug"). ${TAIL}`])
  expect(toasts).toHaveLength(2)
})

test('two sessions that edited the file at the same time are two clashes', async ($, on) => {
  const { edit, toasts, held } = setup($, on, { 'session:other': entry({ [CART]: NOW - MIN }) })
  await edit(CART)
  held.set('session:third', entry({ [CART]: NOW - MIN }, { label: 'Rewrite the totals' }))
  expect((await edit(CART)).context?.[0]).toContain('Rewrite the totals')
  expect(toasts).toHaveLength(2)
})

test('when several sessions edited the file, one note names each of them, newest first', async ($, on) => {
  const { edit, toasts, clock, held } = setup($, on, {
    'session:b': entry({ [CART]: NOW - 10 * MIN }, { label: 'Rewrite the totals' }),
    'session:c': entry({ [CART]: NOW - 2 * MIN }, { label: '' }),
  })

  expect((await edit(CART)).context).toEqual([
    `clash-alert: another Claude Code session in shop edited ${CART} 2 min ago, and another Claude Code session edited it 10 min ago (its first prompt: "Rewrite the totals"). ${TAIL.replace("that session's", "those sessions'")}`,
  ])
  expect(toasts).toEqual(['cart.ts was also edited 2 min ago in another session: shop', 'cart.ts was also edited 10 min ago in another session: Rewrite the totals'])

  // Both are reported now. A newer edit of one of them is reported alone.
  await clock.advance(MIN)
  expect((await edit(CART)).context).toBeUndefined()
  held.set('session:b', entry({ [CART]: NOW + MIN }, { label: 'Rewrite the totals' }))
  expect((await edit(CART)).context).toEqual([`clash-alert: another Claude Code session edited ${CART} just now (its first prompt: "Rewrite the totals"). ${TAIL}`])
})

test('an edit that another session records while this one is recorded still warns', async ($, on) => {
  const s = setup($, on)
  s.duringSet = () => s.held.set('session:other', entry({ [CART]: NOW }))

  expect((await s.edit(CART)).context).toHaveLength(1)
  expect(s.own()!.files).toEqual({ [CART]: NOW })
})

test("this session's own edits never warn, and only its own key is written", async ($, on) => {
  const other = entry({ [CART]: NOW - 5 * MIN })
  const { edit, own, clock, toasts, held } = setup($, on, { 'session:other': other })

  expect((await edit(USER)).context).toBeUndefined()
  await clock.advance(MIN)
  expect((await edit(USER)).context).toBeUndefined()
  expect(toasts).toEqual([])
  expect(own()).toEqual({ label: '', cwd: '/work/shop', at: NOW + MIN, files: { [USER]: NOW + MIN } })
  expect(held.get('session:other')).toEqual(other)
  expect([...held.keys()]).toEqual(['session:other', 'session:me'])
})

test('a relative path is neither warned nor recorded', async ($, on) => {
  const { edit, own } = setup($, on, { 'session:other': entry({ 'src/cart.ts': NOW - MIN }) })

  expect((await edit('src/cart.ts')).context).toBeUndefined()
  expect(own()).toBeUndefined()
})

test('edits older than an hour leave the session key', async ($, on) => {
  const { edit, own, clock } = setup($, on)

  await edit(CART)
  await clock.advance(30 * MIN)
  await edit(USER)
  expect(Object.keys(own()!.files)).toEqual([CART, USER])
  await clock.advance(31 * MIN)
  await edit('/work/shop/src/new.ts')
  expect(Object.keys(own()!.files)).toEqual([USER, '/work/shop/src/new.ts'])
})

test('a failed edit gets the note but is not recorded, and a refused call gets neither', async ($, on) => {
  const s = setup($, on, { 'session:other': entry({ [CART]: NOW - 5 * MIN, [USER]: NOW - 5 * MIN }) })

  s.result = 'error'
  const failed = await s.edit(CART)
  expect(failed.isError).toBe(true)
  expect(failed.context).toEqual([`clash-alert: another Claude Code session edited ${CART} 5 min ago (its first prompt: "Fix the login bug"). ${FAILED_TAIL}`])
  expect(s.own()).toBeUndefined()

  s.result = 'deny'
  const refused = await s.edit(USER)
  expect(refused.deny).toBe('not allowed')
  expect(refused.context).toBeUndefined()
  expect(s.own()).toBeUndefined()

  // The refused call did not use up the warning for USER.
  s.result = 'ok'
  expect((await s.edit(USER)).context).toHaveLength(1)
  expect(s.own()!.files).toEqual({ [USER]: NOW })

  // Nor did the failed one for CART: a refused permission looks the same. The edit that goes through is told once.
  expect((await s.edit(CART)).context?.[0]).toContain(TAIL)
  expect((await s.edit(CART)).context).toBeUndefined()
})

test('each failed try gets the note, and the clash gets one toast', async ($, on) => {
  const s = setup($, on, { 'session:other': entry({ [CART]: NOW - 5 * MIN }) })
  s.result = 'error'
  for (let i = 0; i < 10; i++) expect((await s.edit(CART)).context).toHaveLength(1)
  s.result = 'ok'
  expect((await s.edit(CART)).context).toHaveLength(1)
  expect(s.toasts).toHaveLength(1)

  // Another edit of that session is another clash, and a new session is told anew.
  s.held.set('session:other', entry({ [CART]: NOW }))
  s.result = 'error'
  await s.edit(CART)
  expect(s.toasts).toHaveLength(2)
  await s.end()
  await s.edit(CART)
  expect(s.toasts).toHaveLength(3)
})

test('keys older than 24 hours are dropped, and fresher ones are kept', async ($, on) => {
  const { edit, held } = setup($, on, {
    'session:crashed': entry({ [CART]: NOW - 25 * HOUR }),
    'session:yesterday': entry({ [CART]: NOW - 23 * HOUR }),
    'session:junk': 'not an entry',
  })

  expect((await edit(CART)).context).toBeUndefined()
  expect([...held.keys()]).toEqual(['session:yesterday', 'session:junk', 'session:me'])
})

test('session.end deletes only its own key, and the next session starts afresh', async ($, on) => {
  const { edit, submit, own, end, toasts, held } = setup($, on, { 'session:other': entry({ [CART]: NOW - 5 * MIN }) })

  await submit('Plan the checkout')
  expect((await edit(CART)).context).toHaveLength(1)
  expect(own()!.label).toBe('Plan the checkout')

  await end()
  expect([...held.keys()]).toEqual(['session:other'])

  // After /clear the process goes on as a new session: no label yet, and the other session's edit warns again.
  // The files of the session that ended are not its own.
  expect((await edit(USER)).context).toBeUndefined()
  expect(own()).toEqual({ label: '', cwd: '/work/shop', at: NOW, files: { [USER]: NOW } })
  expect((await edit(CART)).context).toHaveLength(1)
  expect(toasts).toHaveLength(2)
})

test('a session that goes on after another one ended reads its own key back', async ($, on) => {
  const { edit, own, end, held } = setup($, on)
  await edit(USER)
  await end('resume')
  held.set('session:me', entry({ [CART]: NOW - 10 * MIN }, { label: 'Plan the checkout' }))
  await edit(USER)
  expect(own()).toEqual({ label: 'Plan the checkout', cwd: '/work/shop', at: NOW, files: { [CART]: NOW - 10 * MIN, [USER]: NOW } })
})

test('an unload keeps the session key, and every other reason deletes it', async ($, on) => {
  const { end, held } = setup($, on)

  for (const reason of ['clear', 'resume', 'logout', 'prompt_input_exit', 'other'] as const) {
    held.set('session:me', entry({ [CART]: NOW }))
    await end(reason)
    expect(held.has('session:me'), reason).toBe(false)
  }
  held.set('session:me', entry({ [CART]: NOW }))
  held.set('session:other', entry({ [USER]: NOW }))
  await end('unload')
  expect([...held.keys()]).toEqual(['session:me', 'session:other'])
})

// A test loads the module afresh, as a hot reload does, over a key that the earlier instance left.
const earlier = () => ({
  'session:me': entry({ [CART]: NOW - 10 * MIN, '/work/shop/src/old.ts': NOW - 70 * MIN }, { label: 'Plan the checkout' }),
})

test('after a reload the label stays, and an edit keeps the earlier edits that still count', async ($, on) => {
  const { edit, own, reads } = setup($, on, earlier())

  await edit(USER)
  expect(own()).toEqual({ label: 'Plan the checkout', cwd: '/work/shop', at: NOW, files: { [CART]: NOW - 10 * MIN, [USER]: NOW } })
  // The key is read back once, not on every call.
  await edit(CART)
  expect(reads.filter(key => key === 'session:me')).toHaveLength(1)
})

test('a prompt typed after a reload does not replace the label', async ($, on) => {
  const { edit, submit, own } = setup($, on, earlier())

  await submit('Something else entirely')
  await edit(CART)
  expect(own()!.label).toBe('Plan the checkout')
  expect(Object.keys(own()!.files)).toEqual([CART])
})

test('a prompt typed after an edit that restored the label does not replace it either', async ($, on) => {
  const { edit, submit, own } = setup($, on, earlier())

  await edit(USER)
  await submit('Something else entirely')
  await edit(CART)
  expect(own()!.label).toBe('Plan the checkout')
})

test('a key that cannot be read back leaves the session as it is', async ($, on) => {
  const { edit, submit, own, locked } = setup($, on, earlier())
  locked.add('get')

  await submit('A fresh first prompt')
  await edit(USER)
  expect(own()).toEqual({ label: 'A fresh first prompt', cwd: '/work/shop', at: NOW, files: { [USER]: NOW } })
})

test('the label is the first line of the first prompt the person typed, cut to 40 characters', async ($, on) => {
  const { edit, submit, own } = setup($, on)

  await submit('<bash-input>ls</bash-input>')
  await submit('A note from a peer session', { kind: 'peer' })
  await submit('Injected by a hook', { kind: 'composer' }, { isMeta: true })
  await submit('/model', { kind: 'composer' }, { command: { name: 'model', args: '' } })
  await submit('\n  Refactor the checkout flow to use the new cart api\nthen run the tests')
  await submit('A later prompt')
  await edit(CART)

  expect(own()!.label).toBe('Refactor the checkout flow to use the n…')
})

test('the label skips the markup around what the person typed', async ($, on) => {
  const { edit, submit, own, end } = setup($, on)
  const label = async (text: string) => {
    await submit(text, { kind: 'sdk' })
    await edit(CART)
    const found = own()!.label
    await end()
    return found
  }

  expect(await label('<pasted_content id="1">\nlog line\n</pasted_content id="1">\nFix the login bug')).toBe('Fix the login bug')
  expect(await label('<!-- reply 1 -->\nFix the login bug')).toBe('Fix the login bug')
  expect(await label('<task priority="high">\n  Fix the login bug\n</task>')).toBe('Fix the login bug')
  expect(await label('<task>Fix the login bug</task>')).toBe('Fix the login bug')
  expect(await label('Center the <Button> when 1 < 2')).toBe('Center the <Button> when 1 < 2')
  expect(await label('<pasted_content>only a paste</pasted_content>')).toBe('')
  expect(await label('<ide_opened_file>The user opened /x/plan.md.</ide_opened_file>\nFix the login bug')).toBe('Fix the login bug')
  expect(await label('<ide_selection>The user selected:\nconst a = 1\n</ide_selection>Fix the login bug')).toBe('Fix the login bug')
  expect(await label('<system-reminder>\nToday is Monday.\n</system-reminder>\n\nFix the login bug')).toBe('Fix the login bug')
})

test('the first line is what the person typed around the blocks and tags', () => {
  expect(firstLine('Look at <!-- a --> this')).toBe('Look at')
  expect(firstLine(' <!-- a --><!-- b --> <a id="1"> <b:c>Fix</b> the bug</b:c> </a> ')).toBe('Fix</b> the bug')
  expect(firstLine('<Task>\nFix the bug\n</Task>')).toBe('Fix the bug')
  expect(firstLine('<a>\n</b>\n<br/>\n  <a x="1" y=\'2\'>  \nFix the bug')).toBe('Fix the bug')
  expect(firstLine('<a><b></a>\nFix the bug')).toBe('Fix the bug')
  // A tag that is part of what the person says stays, whole.
  for (const typed of [
    '<T extends Foo<Bar>> fails to compile',
    '<a x="1>2"> fix this',
    '<a x="1>2">fix this</a>',
    '</div> is missing',
    'fix the closing </div>',
    '<Button> is too wide',
    '<b>Fix</b> the <b>bug</b>',
    '<a>Fix the bug</b>',
    '<a>Fix the bug</ab>',
    '<https://example.com/x> is down',
    '<br> <br>',
  ])
    expect(firstLine(typed)).toBe(typed)
  expect(firstLine('a </b')).toBe('a </b')
  expect(firstLine('<T is not closed')).toBe('<T is not closed')
  expect(firstLine('1 > 0 </ 2>')).toBe('1 > 0 </ 2>')
  expect(firstLine('Why </a> b>')).toBe('Why </a> b>')
  expect(firstLine('<br></br>')).toBe('')
  // What follows the start of a block that is not closed may be the paste itself.
  expect(firstLine('<pasted_content id="1">\nlog line')).toBe('')
  expect(firstLine('Fix this\n<pasted_content id="1">\nlog line')).toBe('Fix this')
})

test('a long prompt is read up to a line end, and a long first line is still a label', () => {
  const paste = (length: number) => `<!--${'x'.repeat(length)}-->\n`
  expect(firstLine(paste(90_000) + 'Fix the bug\n' + 'x'.repeat(50_000))).toBe('Fix the bug')
  // The key would be cut in half here.
  expect(firstLine(paste(99_970) + 'ghp_' + 'k'.repeat(36))).toBe('')
  expect(firstLine('Fix ' + 'x'.repeat(200_000)).slice(0, 10)).toBe('Fix xxxxxx')
})

test('a hostile megabyte does not hold the prompt', () => {
  const shapes = ['<!--', '</a', '</a>', '<a>', '<pasted_content', '<pasted_content ', '<pasted_content</pasted_content ', '<a <a', '<!-->', '<ide_a></ide_a', ' ', '\n', '<', '</a>x', '<ide_', 'a', '"', "'", '<a "', '<a "\'', '""']
  for (const shape of shapes) {
    const many = shape.repeat(Math.ceil(1_000_000 / shape.length))
    for (const text of [many, `Fix this\n${many}`, `${many} x`, `x ${many}`, `<${many}>`, `<a ${many}`, `<a>${many.slice(0, 99_000)}</a>`]) {
      const started = performance.now()
      firstLine(text)
      expect(performance.now() - started, JSON.stringify(text.slice(0, 40))).toBeLessThan(250)
    }
  }
  // Tags closed in turn, down to the text in the middle.
  const names = Array.from({ length: 6_000 }, (_, i) => `a${i}`)
  const nested = `${names.map(n => `<${n}>`).join('')}Fix${names.toReversed().map(n => `</${n}>`).join('')}`
  const started = performance.now()
  expect(firstLine(nested).slice(0, 20)).toBe('Fix')
  expect(performance.now() - started).toBeLessThan(250)
})

test('the label is masked, and empty when masking fails', async ($, on) => {
  const s = setup($, on)

  await s.submit('Deploy with token hunter2')
  await s.edit(CART)
  expect(s.own()!.label).toBe('Deploy with token [REDACTED]')

  await s.end()
  s.isRedactFailing = true
  await s.submit('Deploy with token hunter2')
  await s.edit(CART)
  expect(s.own()!.label).toBe('')
})

test('a store that times out does not break the call, the prompt or the end of the session', async ($, on) => {
  const s = setup($, on, { 'session:other': entry({ [CART]: NOW - 5 * MIN }) })
  for (const call of ['keys', 'get', 'set', 'delete'] as const) s.locked.add(call)

  await s.submit('Fix the cart')
  const r = await s.edit(CART)
  expect(r.isError).toBeUndefined()
  expect(r.deny).toBeUndefined()
  expect(r.context).toBeUndefined()
  await s.end()
  expect(s.toasts).toEqual([])
})

test('a write that times out still lets the warning through', async ($, on) => {
  const s = setup($, on, { 'session:other': entry({ [CART]: NOW - 5 * MIN }) })
  s.locked.add('set')

  expect((await s.edit(CART)).context).toHaveLength(1)
  expect(s.own()).toBeUndefined()
})

test('the clashes are the edits of that file by other sessions inside the window, newest first', () => {
  const others = [
    { id: 'a', entry: entry({ [CART]: NOW - 30 * MIN }, { label: 'older' }) },
    { id: 'b', entry: entry({ [CART]: NOW - 3 * MIN }, { label: 'newer' }) },
    { id: 'c', entry: entry({ [USER]: NOW - MIN }) },
  ]
  const newer = { id: 'b', path: CART, editedAt: NOW - 3 * MIN, label: 'newer', cwd: '/work/shop' }
  expect(findClashes(others, CART, NOW)).toEqual([newer, { ...newer, id: 'a', editedAt: NOW - 30 * MIN, label: 'older' }])
  expect(findClashes(others, CART, NOW + 31 * MIN)).toEqual([newer])
  expect(findClashes(others, '/work/shop/none.ts', NOW)).toEqual([])
  expect(findClashes(others, CART, NOW + 58 * MIN)).toEqual([])
})

test('the note and the toast name a session by its folder when it has no label, and say "just now" under a minute', () => {
  const clash = { id: 'b', path: CART, editedAt: NOW - 90_000, label: '', cwd: '/work/shop' }
  expect(noteText([clash], NOW, false)).toBe(`clash-alert: another Claude Code session in shop edited ${CART} 1 min ago. ${TAIL}`)
  expect(toastText(clash, NOW)).toBe('cart.ts was also edited 1 min ago in another session: shop')

  const bare = { ...clash, cwd: '', editedAt: NOW - 10_000 }
  expect(noteText([bare], NOW, false)).toBe(`clash-alert: another Claude Code session edited ${CART} just now. ${TAIL}`)
  expect(toastText(bare, NOW)).toBe('cart.ts was also edited just now in another session')
})

test('the pruning rules: a key is stale after 24 hours, an edit leaves after an hour, a bad value is no entry', () => {
  expect(isStale(entry({}, { at: NOW - 24 * HOUR }), NOW)).toBe(false)
  expect(isStale(entry({}, { at: NOW - 24 * HOUR - 1 }), NOW)).toBe(true)
  expect(recentFiles({ a: NOW - HOUR, b: NOW - HOUR - 1 }, NOW)).toEqual({ a: NOW - HOUR })
  expect(parseEntry({ label: 'x', cwd: '/c', at: 1, files: { a: 1 } })).toEqual({ label: 'x', cwd: '/c', at: 1, files: { a: 1 } })
  for (const bad of [undefined, null, 'text', 5, {}, { at: 'now', files: {} }, { at: 1 }, { at: 1, files: null }]) expect(parseEntry(bad)).toBeUndefined()
})

test('a cut label never splits an emoji', async () => {
  expect(await makeLabel('x'.repeat(38) + '😀😀😀', async text => text)).toBe('x'.repeat(38) + '😀…')
  expect(await makeLabel('x'.repeat(40), async text => text)).toBe('x'.repeat(40))
})
