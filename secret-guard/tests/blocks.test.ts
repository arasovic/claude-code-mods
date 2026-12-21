import { expect, test, type Engine } from 'claude-code/testing'

// Synthetic value, built so this file holds no literal that a scanner flags (the same format as guard.test.ts's AWS).
const AWS = 'AKIA' + 'ABCDEFGHIJKLMNOP'
const ENV_PATH = '/Users/me/app/.env'
const ENV_COMMAND = 'cat /Users/me/app/.env | head -n 3'

const view = async ($: Engine) => (await $.command.run({
  command: 'secret-guard',
  args: '',
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 80 },
})).text ?? ''

test('with nothing blocked or hidden the view says so in one line', async $ => {
  expect(await view($)).toBe('Nothing blocked or hidden since this load.')
  // The answer is for the person alone: the model never reads it.
  expect((await $.command.run({ command: 'secret-guard', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })).isTextDisplayOnly).toBe(true)
})

test('a blocked Bash call and a blocked Read call are listed by tool and category, with no command text or path', async ($, on) => {
  on('tool.call', () => ({ result: 'ran' }))
  expect((await $.tool.call({ tool: 'Bash', command: ENV_COMMAND })).deny).toContain('secret-guard:')
  expect((await $.tool.call({ tool: 'Read', file_path: ENV_PATH })).deny).toContain('secret-guard:')
  const text = await view($)
  expect(text).toContain('Since this load: 2 blocked, 0 hidden')
  expect(text).toContain('Bash · secret command: 1')
  expect(text).toContain('Read · credential file: 1')
  expect(text).toMatch(/\d\d:\d\d:\d\d {2}blocked {2}Read · credential file/)
  for (const leaked of ['.env', 'cat', '/Users/me', 'head']) expect(text).not.toContain(leaked)
})

test('a scrubbed result shows the rule name and its count, never the value', async ($, on) => {
  on('tool.call', () => ({ result: `one ${AWS} two ${AWS}` }))
  const r = await $.tool.call({ tool: 'Read', file_path: 'notes.txt' })
  expect(JSON.stringify(r)).not.toContain(AWS)
  const text = await view($)
  expect(text).toContain('Hidden\n  Read · aws-key: 2')
  expect(text).toMatch(/\d\d:\d\d:\d\d {2}hidden {2}Read · aws-key/)
  expect(text).not.toContain(AWS)
  expect(text).not.toContain('notes.txt')
})

test('a key in a row that is appended shows the door it came in by', async ($) => {
  await $.session.append({
    message: { type: 'user', role: 'user', content: [{ type: 'text', text: `key ${AWS}` }] },
    door: 'prompt',
    origin: { kind: 'user' },
    uuid: 'row-1',
  } as never)
  expect(await view($)).toContain('prompt · aws-key: 1')
})

test('a check that fails before the call ran is recorded with its tool', async ($, on) => {
  on('tool.call', () => ({ result: 'ran' }))
  // A BigInt argument makes the check's JSON.stringify throw before it calls the tool.
  await $.tool.call({ tool: 'mcp__x__send', n: 1n } as never)
  const text = await view($)
  expect(text).toContain('mcp__x__send · check failed before the call: 1')
})

test('a check that fails after the call started is recorded as such', async ($, on) => {
  on('tool.call', () => { throw new Error('beneath') })
  await $.tool.call({ tool: 'Bash', command: 'git status' })
  expect(await view($)).toContain('Bash · check failed after the call started: 1')
})

test('groups list the most frequent first and the recent list keeps the last 10, newest first', async ($, on) => {
  on('tool.call', () => ({ result: 'ran' }))
  for (let i = 0; i < 3; i++) await $.tool.call({ tool: 'Write', file_path: ENV_PATH, content: 'x' })
  for (let i = 0; i < 12; i++) await $.tool.call({ tool: 'Edit', file_path: ENV_PATH, old_string: 'a', new_string: 'b' })
  const text = await view($)
  expect(text.indexOf('Edit · credential file: 12')).toBeGreaterThan(-1)
  expect(text.indexOf('Edit · credential file: 12')).toBeLessThan(text.indexOf('Write · credential file: 3'))
  expect(text).toContain('Last 10, newest first')
  expect(text.split('\n').filter(line => /^ {2}\d\d:\d\d:\d\d {2}blocked/.test(line))).toHaveLength(10)
  expect(text).not.toContain('Write · credential file\n')
})

test('a refused command registration leaves the status and the env_check tool in place', async ($, on) => {
  const seen: string[] = []
  on('env.get', () => ({ value: undefined }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('command.register', () => { throw new Error('refused') })
  on('tool.register', (_$, e) => (seen.push(e.name), { value: { tool: e.name } }) as never)
  on('ui.status', (_$, e) => (seen.push(e.text ?? ''), { value: undefined }))
  await $.session.start({ cwd: '/x', surface: null, isInteractive: true })
  expect(seen.some(s => s.includes('secrets:'))).toBe(true)
  expect(seen.some(s => s.includes('env_check'))).toBe(true)
})
