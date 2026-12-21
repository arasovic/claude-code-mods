import { expect, test, type TestBody } from 'claude-code/testing'

import { committed, note, shown } from '../hooks/register'

const BIG = '[main 1a2b3c4] Add the parser\n 2 files changed, 31 insertions(+), 4 deletions(-)\n'
const SMALL = '[main 5d6e7f8] Fix a typo\n 1 file changed, 1 insertion(+), 1 deletion(-)\n'

// Bash prints `state.stdout`; every other tool succeeds. The toasts shown.
// The session repo is `state.root` (none when null). Git answers from `state.head` ('' is a repo with no commit, exit 1), with `state.numstat` for `git show`; a Bash call moves HEAD to `state.after` when that is set.
// `state.failNext` makes the next HEAD lookup throw or exit with that code.
function setup(...[$, on]: Parameters<TestBody>) {
  const state = { stdout: BIG, toasts: [] as string[], root: null as string | null, head: '', after: undefined as string | undefined, numstat: '', isGitDown: false, failNext: undefined as 'throw' | number | undefined, gitCalls: [] as string[] }
  const git = (exitCode: number, stdout = '') => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
  on('tool.call', (_$, e) => {
    if (e.tool === 'Bash' && state.after !== undefined) state.head = state.after
    return { result: e.tool === 'Bash' ? { stdout: state.stdout, stderr: '', interrupted: false } : { success: true } } as never
  })
  on('session.repo', () => ({ value: state.root === null ? null : { root: state.root, remote: null, internal: false, name: null } }))
  on('process.run', (_$, e) => {
    state.gitCalls.push(e.argv.slice(1).join(' '))
    if (state.isGitDown) throw new Error('git is not installed')
    if (e.argv[1] === 'rev-parse') {
      const fail = state.failNext
      state.failNext = undefined
      if (fail === 'throw') throw new Error('git crashed')
      if (fail !== undefined) return git(fail)
      return state.head ? git(0, state.head + '\n') : git(1)
    }
    return git(0, state.numstat)
  })
  on('ui.toast', (_$, e) => (state.toasts.push(e.text), { value: undefined }))
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  // agentId is not in every build's Bash input type, but it reaches the hook.
  const run = async (command = 'git commit -m "Add the parser"', agentId?: string) => (await $.tool.call({ tool: 'Bash', command, agentId } as never)).context
  const skill = (name: string) => $.tool.call({ tool: 'Skill', skill: name })
  return { state, run, skill }
}

test('a big commit with no review gets the note, a small one does not', async ($, on) => {
  const { state, run } = setup($, on)
  expect(await run()).toEqual([note('1a2b3c4', 35)])
  expect(state.toasts).toEqual(['commit 1a2b3c4 changed 35 lines with no review; Claude was asked to review it'])
  state.stdout = SMALL
  expect(await run()).toBeUndefined()
  expect(state.toasts).toHaveLength(1)
})

test('a review skill, a reviewer agent or a typed /code-review covers the next commit only', async ($, on) => {
  const { run, skill } = setup($, on)
  await skill('code-review')
  expect(await run()).toBeUndefined()

  await $.tool.call({ tool: 'Agent', description: 'Review', prompt: 'Review the diff', subagent_type: 'feature-dev:code-reviewer' })
  expect(await run()).toBeUndefined()

  await $.prompt.submit({ text: '/code-review', wait: false, origin: { kind: 'composer' }, command: { name: 'code-review', args: '' } })
  expect(await run()).toBeUndefined()

  // The last review was spent, and a skill that is not a review does not count.
  await skill('pdf')
  expect(await run()).toEqual([note('1a2b3c4', 35)])
})

test('a review after a note answers that note and does not cover the next commit', async ($, on) => {
  const { state, run, skill } = setup($, on)
  expect(await run()).toEqual([note('1a2b3c4', 35)])
  await skill('code-review')
  expect(await run()).toEqual([note('1a2b3c4', 35)])

  // Once the note is answered, the next review covers the next commit again.
  await skill('code-review')
  await skill('code-review')
  expect(await run()).toBeUndefined()

  // A note nobody answered waits only until the next commit.
  expect(await run()).toEqual([note('1a2b3c4', 35)])
  state.stdout = SMALL
  await run()
  state.stdout = BIG
  await skill('code-review')
  expect(await run()).toBeUndefined()
})

test('other commands, quiet commits and subagent commits get no note', async ($, on) => {
  const { state, run } = setup($, on)
  expect(await run('git log -1')).toBeUndefined()
  expect(await run('cat release-notes.txt')).toBeUndefined()
  expect(await run('git commit -m "x"', 'a1')).toBeUndefined()
  state.stdout = ''
  expect(await run('git commit -q -m "x"')).toBeUndefined()
  expect(state.toasts).toHaveLength(0)
})

const numstat = (...rows: string[]) => 'abc1234\n\n' + rows.map(row => row + '\n').join('')

test('a quiet commit of 30 or more lines is seen by the new HEAD', async ($, on) => {
  const { state, run } = setup($, on)
  state.stdout = ''
  state.root = '/repo'
  state.head = 'a'.repeat(40)
  state.after = 'b'.repeat(40)
  state.numstat = numstat('30\t4\tsrc/a.ts', '6\t0\tsrc/b.ts')
  expect(await run('git add -A && git commit -q -m "feat: add sample"')).toEqual([note('abc1234', 40)])
  expect(state.toasts).toEqual(['commit abc1234 changed 40 lines with no review; Claude was asked to review it'])
  expect(state.gitCalls).toEqual(['rev-parse --verify -q HEAD', 'rev-parse --verify -q HEAD', `show --numstat --format=%h ${'b'.repeat(40)}`])
})

test('a quiet root commit is seen, and a quiet commit under 30 lines is not', async ($, on) => {
  const { state, run } = setup($, on)
  state.stdout = ''
  state.root = '/repo'
  state.after = 'c'.repeat(40)
  state.numstat = numstat('35\t0\tsrc/a.ts')
  expect(await run('git commit -q -m init')).toEqual([note('abc1234', 35)])

  state.after = 'd'.repeat(40)
  state.numstat = numstat('20\t5\tsrc/a.ts')
  expect(await run('git commit -q -m "small"')).toBeUndefined()
  expect(state.toasts).toHaveLength(1)
})

test('a commit that failed or did nothing leaves HEAD where it was and gets no note', async ($, on) => {
  const { state, run } = setup($, on)
  state.stdout = ''
  state.root = '/repo'
  state.head = 'a'.repeat(40)
  state.numstat = numstat('40\t0\tsrc/a.ts')
  expect(await run('git commit -q -m "nothing to commit"')).toBeUndefined()
  // No HEAD before and none after: a first commit that failed.
  state.head = ''
  expect(await run('git commit -q -m "first"')).toBeUndefined()
  expect(state.gitCalls.some(call => call.startsWith('show'))).toBe(false)
  expect(state.toasts).toHaveLength(0)
})

test('a failed HEAD lookup before the call is no proof of a commit', async ($, on) => {
  const { state, run } = setup($, on)
  state.stdout = ''
  state.root = '/repo'
  state.head = 'a'.repeat(40)
  state.after = 'b'.repeat(40)
  state.numstat = numstat('40\t0\tsrc/a.ts')
  state.failNext = 'throw'
  expect(await run('git commit -q -m x')).toBeUndefined()
  state.head = 'a'.repeat(40)
  state.failNext = 128
  expect(await run('git commit -q -m x')).toBeUndefined()
  expect(state.gitCalls.some(call => call.startsWith('show'))).toBe(false)
  expect(state.toasts).toHaveLength(0)
})

test('no repo or no git leaves a quiet commit alone, and git summary output still counts without a repo', async ($, on) => {
  const { state, run } = setup($, on)
  state.stdout = ''
  state.after = 'b'.repeat(40)
  state.numstat = numstat('40\t0\tsrc/a.ts')
  expect(await run('git commit -q -m x')).toBeUndefined()
  expect(state.gitCalls).toEqual([])

  state.root = '/repo'
  state.isGitDown = true
  expect(await run('git commit -q -m x')).toBeUndefined()

  state.stdout = BIG
  expect(await run()).toEqual([note('1a2b3c4', 35)])
  expect(state.toasts).toHaveLength(1)
})

test('a summary line wins and a command that is not a commit makes no git call', async ($, on) => {
  const { state, run } = setup($, on)
  state.root = '/repo'
  state.head = 'a'.repeat(40)
  state.after = 'b'.repeat(40)
  state.numstat = numstat('1\t0\tsrc/a.ts')
  expect(await run()).toEqual([note('1a2b3c4', 35)])
  expect(state.gitCalls).not.toContain(`show --numstat --format=%h ${'b'.repeat(40)}`)

  state.gitCalls.length = 0
  expect(await run('git log -1')).toBeUndefined()
  expect(await run('git commit -q -m "x"', 'a1')).toBeUndefined()
  expect(state.gitCalls).toEqual([])
})

test('a new session forgets a review and a waiting note', async ($, on) => {
  const { run, skill } = setup($, on)
  await skill('code-review')
  await $.session.end({ reason: 'clear', sessionId: 's', resume: { id: 's' } })
  expect(await run()).toEqual([note('1a2b3c4', 35)])

  await $.session.end({ reason: 'clear', sessionId: 's', resume: { id: 's' } })
  await skill('code-review')
  expect(await run()).toBeUndefined()
})

test('the hash and the line count come from git commit output', () => {
  expect(committed('[main (root-commit) abcdef1] Init\n 3 files changed, 40 insertions(+)\n')).toEqual({ sha: 'abcdef1', lines: 40 })
  // Two commits in one call: the last hash, both counts.
  expect(committed('[detached HEAD 1234abc] A\n 1 file changed, 2 deletions(-)\n[detached HEAD 5678def] B\n 1 file changed, 3 insertions(+)\n')).toEqual({ sha: '5678def', lines: 5 })
  expect(committed('nothing to commit, working tree clean\n')).toBeUndefined()
})

test('the hash and the line count come from git show --numstat, a binary file counting 0', () => {
  expect(shown(numstat('30\t4\tsrc/a.ts', '-\t-\tlogo.png', '6\t0\tb.ts'))).toEqual({ sha: 'abc1234', lines: 40 })
  expect(shown('abc1234\n')).toEqual({ sha: 'abc1234', lines: 0 })
  expect(shown('')).toBeUndefined()
})
