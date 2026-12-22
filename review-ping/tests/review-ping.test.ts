import { expect, mock, test, type TestBody } from 'claude-code/testing'

import { commitPlaces, note, printed } from '../hooks/register'

const BIG = '[main 1a2b3c4] Add the parser\n 2 files changed, 31 insertions(+), 4 deletions(-)\n'
const LOUD = { name: 'commit 1a2b3c4', lines: 35, show: 'git show 1a2b3c4' }
const SMALL = '[main 5d6e7f8] Fix a typo\n 1 file changed, 1 insertion(+), 1 deletion(-)\n'

// Bash prints state.stdout; every other tool succeeds. The toasts shown.
// Git answers in the folders of state.repos, as the -C options name them ('' is the session's folder), and in no other. A repository holds
// HEAD's own log with the newest move first, empty when it has no commit, and what the next Bash call adds to that log. That call also makes a missing one.
// state.numstat holds the rows of a commit by "<hash>", or of a change between two by "<from> <to>", each a letter for the hash it repeats.
// state.fail makes git calls of that kind throw or exit with that code.
type Move = [hash: string, why: string]
type Repo = { moves: Move[]; next: Move[]; isMissing?: boolean }
const hash = (letter: string) => letter.repeat(40)
function setup(...[$, on]: Parameters<TestBody>) {
  const state = {
    stdout: BIG, isError: false, toasts: [] as string[], repos: {} as Record<string, Repo>, numstat: {} as Record<string, string[]>,
    fail: {} as Record<string, 'throw' | number>, gitCalls: [] as string[],
  }
  const git = (exitCode: number, rows: string[] = []) => ({ value: { exitCode, stdout: rows.map(row => row + '\n').join(''), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
  on('tool.call', (_$, e) => {
    if (e.tool === 'Bash') for (const repo of new Set(Object.values(state.repos))) Object.assign(repo, { moves: [...repo.next.splice(0), ...repo.moves], isMissing: false })
    return { isError: (e.tool === 'Bash' && state.isError) || undefined, result: e.tool === 'Bash' ? { stdout: state.stdout, stderr: '', interrupted: false } : { success: true } } as never
  })
  on('session.cwd', () => ({ value: '/repo' }))
  mock.env(on, { HOME: '/home/me' })
  on('process.run', (_$, e) => {
    const at = e.argv.findIndex(word => ['rev-parse', 'log', 'diff-tree'].includes(word))
    const [kind = '', ...args] = e.argv.slice(at)
    state.gitCalls.push([kind, ...args].join(' '))
    const fail = state.fail[kind]
    if (fail === 'throw') throw new Error('git crashed')
    if (fail !== undefined) return git(fail)
    const repo = state.repos[e.argv.slice(1, at).filter(word => word !== '-C').join(' ')]
    if (!repo || repo.isMissing) return git(128)
    if (kind === 'log') return git(0, repo.moves.slice(0, Number(args[args.indexOf('-n') + 1])).map(([letter, why]) => `${hash(letter)} ${letter.repeat(7)} ${why}`))
    if (kind === 'diff-tree') return git(0, state.numstat[args.filter(word => /^[a-z]{40}$/.test(word)).map(word => word[0]).join(' ')])
    return repo.moves[0] ? git(0, [hash(repo.moves[0][0])]) : git(1)
  })
  on('ui.toast', (_$, e) => (state.toasts.push(e.text), { value: undefined }))
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  // agentId is not in every build's Bash input type, but it reaches the hook.
  const run = async (command = 'git commit -m "Add the parser"', agentId?: string) => (await $.tool.call({ tool: 'Bash', command, agentId } as never)).context
  const skill = (name: string) => $.tool.call({ tool: 'Skill', skill: name })
  // A repository at commit a, whose commits print nothing.
  const quiet = (folder = ''): Repo => {
    state.stdout = ''
    return (state.repos[folder] = { moves: [['a', 'commit (initial): init']], next: [] })
  }
  return { state, run, skill, quiet }
}

test('a big commit with no review gets the note, a small one does not', async ($, on) => {
  const { state, run } = setup($, on)
  expect(await run()).toEqual([note(LOUD)])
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
  expect(await run()).toEqual([note(LOUD)])
})

test('a review after a note answers that note and does not cover the next commit', async ($, on) => {
  const { state, run, skill } = setup($, on)
  expect(await run()).toEqual([note(LOUD)])
  await skill('code-review')
  expect(await run()).toEqual([note(LOUD)])

  // Once the note is answered, the next review covers the next commit again.
  await skill('code-review')
  await skill('code-review')
  expect(await run()).toBeUndefined()

  // A note nobody answered waits only until the next commit.
  expect(await run()).toEqual([note(LOUD)])
  state.stdout = SMALL
  await run()
  state.stdout = BIG
  await skill('code-review')
  expect(await run()).toBeUndefined()
})

test('other commands and subagent commits get no note', async ($, on) => {
  const { state, run } = setup($, on)
  expect(await run('git log -1')).toBeUndefined()
  expect(await run('cat release-notes.txt')).toBeUndefined()
  expect(await run('git commit -m "x"', 'a1')).toBeUndefined()
  expect(state.toasts).toHaveLength(0)
})

test('a quiet commit of 30 or more lines is seen by HEAD, and one under 30 lines is not', async ($, on) => {
  const { state, run, quiet } = setup($, on)
  const repo = quiet()
  repo.next = [['b', 'commit: feat: add sample']]
  state.numstat = { b: ['30\t4\tsrc/a.ts', '6\t0\tsrc/b.ts', '-\t-\tlogo.png'], c: ['20\t5\tsrc/a.ts'] }
  expect(await run('git add -A && git commit -q -m "feat: add sample"')).toEqual([note({ name: 'commit bbbbbbb', lines: 40, show: 'git show bbbbbbb' })])
  expect(state.toasts).toEqual(['commit bbbbbbb changed 40 lines with no review; Claude was asked to review it'])

  repo.next = [['c', 'commit: small']]
  expect(await run('git commit -q -m small')).toBeUndefined()
  expect(state.toasts).toHaveLength(1)
})

test('a quiet first commit is seen, and a renamed file counts only its changed lines', async ($, on) => {
  const { state, run, quiet } = setup($, on)
  const repo = quiet()
  repo.moves = []
  repo.next = [['c', 'commit (initial): init']]
  state.numstat = { c: ['35\t0\tsrc/a.ts'] }
  expect(await run('git commit -q -m init')).toEqual([note({ name: 'commit ccccccc', lines: 35, show: 'git show ccccccc' })])
  // git shows nothing for a first commit without --root, and counts a renamed file twice without -M.
  expect(state.gitCalls.at(-1)).toBe(`diff-tree -r -M --numstat --root --no-commit-id ${hash('c')}`)
})

test('a commit in a repository or a worktree that the command itself makes is seen', async ($, on) => {
  const { state, run, quiet } = setup($, on)
  state.numstat = { b: ['33\t0\tsrc/a.ts'] }
  const seen = [note({ name: 'commit bbbbbbb', lines: 33, show: 'git show bbbbbbb' })]
  Object.assign(quiet(), { moves: [], next: [['b', 'commit (initial): init']], isMissing: true })
  expect(await run('git init -q && git add -A && git commit -qm init')).toEqual(seen)
  Object.assign(quiet('../wt'), { moves: [], next: [['b', 'commit: work'], ['a', '']], isMissing: true })
  expect(await run('git worktree add -q ../wt && cd ../wt && git commit -qam work')).toEqual(seen)
})

test('two commits in one command count together, and a branch switch counts nothing', async ($, on) => {
  const { state, run, quiet } = setup($, on)
  const repo = quiet()
  repo.next = [['c', 'commit: two'], ['b', 'commit: one']]
  state.numstat = { b: ['200\t0\tbig.ts'], c: ['1\t0\tsmall.ts'], d: ['900\t0\tother.ts'], e: ['5\t0\tsmall.ts'] }
  expect(await run('git commit -qam one; git add s.ts; git commit -qm two')).toEqual([note({ name: '2 commits up to ccccccc', lines: 201, show: 'git show bbbbbbb ccccccc' })])

  repo.next = [['e', 'commit: five lines'], ['d', 'checkout: moving from main to next']]
  expect(await run('git checkout -q -b next origin/main && git commit -qm "five lines"')).toBeUndefined()
  repo.next = [['d', 'checkout: moving from next to other']]
  expect(await run('git checkout -q other && git commit -qm "nothing to commit"')).toBeUndefined()
})

test('commits in two repositories count together, and one repository under two names counts once', async ($, on) => {
  const { state, run, quiet } = setup($, on)
  quiet('../api').next = [['b', 'commit: api']]
  quiet('../web').next = [['c', 'commit: web']]
  state.numstat = { b: ['20\t0\tapi.ts'], c: ['15\t0\tweb.ts'], d: ['16\t0\tapi.ts'] }
  expect((await run('git -C ../api commit -qam api && git -C ../web commit -qam web'))?.[0]).toContain('You made 2 commits up to bbbbbbb with 35 changed lines')

  const api = quiet('../api')
  state.repos = { '../api': api, '../api src': api }
  api.next = [['d', 'commit: more']]
  expect(await run('cd ../api && git commit -qm more; cd src && git commit -qm none')).toBeUndefined()
})

test('a merge counts nothing of its own, and the commit beside it still counts', async ($, on) => {
  const { state, run, quiet } = setup($, on)
  const repo = quiet()
  state.numstat = { c: ['40\t0\tc.ts'] }
  repo.next = [['b', 'commit (merge): Merge branch far']]
  expect(await run('git merge --no-commit far; git commit -qm merge')).toBeUndefined()
  repo.next = [['c', 'commit: work'], ['d', 'commit (merge): Merge branch far']]
  expect(await run('git commit -qm merge && git commit -qam work')).toEqual([note({ name: 'commit ccccccc', lines: 40, show: 'git show ccccccc' })])
})

test('an amend counts what it changed, and one of the message alone neither asks for a review nor spends one', async ($, on) => {
  const { state, run, skill, quiet } = setup($, on)
  const repo = quiet()
  await skill('code-review')
  repo.next = [['b', 'commit: work']]
  state.numstat = { b: ['300\t0\tc.ts'], c: ['300\t0\tc.ts'], d: ['340\t0\tc.ts'], 'c d': ['40\t0\tc.ts'], e: ['340\t0\tc.ts'], f: ['50\t0\td.ts'] }
  expect(await run('git commit -qm work')).toBeUndefined()

  // git prints the whole commit's summary for an amend without -q.
  state.stdout = '[main ccccccc] better words\n 1 file changed, 300 insertions(+)\n'
  repo.next = [['c', 'commit (amend): better words']]
  expect(await run('git commit --amend -m "better words"')).toBeUndefined()
  state.stdout = '[main ddddddd] better words\n 1 file changed, 340 insertions(+)\n'
  repo.next = [['d', 'commit (amend): better words']]
  expect(await run('git commit --amend --no-edit')).toEqual([note({ name: 'commit ddddddd', lines: 40, show: 'git diff cccccccccccc ddddddd' })])

  // The review of that note, then one ahead of the next work, which an amend of the message leaves standing.
  await skill('code-review')
  await skill('code-review')
  state.stdout = ''
  repo.next = [['e', 'commit (amend): words']]
  expect(await run('git commit --amend -qm words')).toBeUndefined()
  repo.next = [['f', 'commit: more']]
  expect(await run('git commit -qm more')).toBeUndefined()
})

test('a commit is found in the folder the command commits in, by HEAD or else by the summary line', async ($, on) => {
  const { state, run, quiet } = setup($, on)
  const repo = quiet('../wt')
  state.numstat = { b: ['90\t0\tw.ts'], c: ['90\t0\tw.ts'], d: ['90\t0\tw.ts'] }
  const seen = (letter: string) => [note({ name: `commit ${letter.repeat(7)}`, lines: 90, show: `git show ${letter.repeat(7)}` })]
  repo.next = [['b', 'commit: work']]
  expect(await run('cd ../wt && git commit -qm work')).toEqual(seen('b'))
  repo.next = [['c', 'commit: work']]
  expect(await run('git -C ../wt commit -qm work')).toEqual(seen('c'))

  expect(await run('cd "$WT" && git commit -qm work')).toBeUndefined()
  state.stdout = BIG
  expect(await run('cd "$WT" && git commit -m work')).toEqual([note(LOUD)])

  // One commit that HEAD tells of, and one in a folder that git cannot find.
  repo.next = [['d', 'commit: work']]
  expect(await run('cd ../wt && git commit -qm work; cd "$WT" && git commit -m work')).toEqual([note({ name: '2 commits up to ddddddd', lines: 125, show: 'git show 1a2b3c4 ddddddd' })])
})

test('a cd that ends inside a subshell does not hide a commit in the session folder', async ($, on) => {
  const { state, run, quiet } = setup($, on)
  quiet('../web')
  quiet().next = [['b', 'commit: work']]
  state.numstat = { b: ['40\t0\tsrc/a.ts'] }
  expect(await run('(cd ../web && npm test) && git commit -qam work')).toEqual([note({ name: 'commit bbbbbbb', lines: 40, show: 'git show bbbbbbb' })])
})

test('a commit whose command then fails is seen, and one that did nothing is not', async ($, on) => {
  const { state, run, quiet } = setup($, on)
  const repo = quiet()
  state.isError = true
  repo.next = [['b', 'commit: work']]
  state.numstat = { b: ['40\t0\tsrc/a.ts'] }
  expect(await run('git commit -qm work && git push')).toEqual([note({ name: 'commit bbbbbbb', lines: 40, show: 'git show bbbbbbb' })])

  expect(await run('git commit -q -m "nothing to commit"')).toBeUndefined()
  // No HEAD before and none after: a first commit that failed.
  repo.moves = []
  expect(await run('git commit -q -m "first"')).toBeUndefined()
  expect(state.toasts).toHaveLength(1)
})

test('a git call that fails leaves a quiet commit alone, and the summary line still counts', async ($, on) => {
  const { state, run, quiet } = setup($, on)
  const repo = quiet()
  state.numstat = { b: ['40\t0\tsrc/a.ts'] }
  const start = repo.moves
  for (const kind of ['rev-parse', 'log', 'diff-tree']) for (const fail of ['throw', 128] as const) for (const stdout of ['', BIG]) {
    state.fail = { [kind]: fail }
    Object.assign(repo, { moves: start, next: [['b', 'commit: work']] })
    state.stdout = stdout
    expect(await run('git commit -m x'), `${kind} ${fail}`).toEqual(stdout ? [note(LOUD)] : undefined)
  }
})

test('a HEAD that its own log no longer shows is no proof of a commit', async ($, on) => {
  const { state, run, quiet } = setup($, on)
  const repo = quiet()
  state.numstat = { b: ['40\t0\tsrc/a.ts'] }
  // The log is read 50 moves back, so the HEAD before is out of sight.
  repo.next = Array.from({ length: 50 }, (): Move => ['b', 'commit: work'])
  expect(await run('git commit -qm x')).toBeUndefined()
})

test('a command that names no git commit makes no git call, and one by a subagent makes none either', async ($, on) => {
  const { state, run, quiet } = setup($, on)
  quiet()
  for (const command of ['git log -1', 'npm run commit', 'cat commit.txt; git status']) expect(await run(command), command).toBeUndefined()
  expect(await run('git commit -q -m "x"', 'a1')).toBeUndefined()
  expect(state.gitCalls).toEqual([])
})

test('a git command with the word commit in it counts nothing when nothing was committed', async ($, on) => {
  const { state, run, quiet } = setup($, on)
  const repo = quiet()
  state.numstat = { b: ['900\t0\tother.ts'] }
  repo.next = [['b', 'checkout: moving from main to feat/commit-nudge']]
  expect(await run('git checkout -q feat/commit-nudge')).toBeUndefined()
  expect(await run('git log --grep commit')).toBeUndefined()
  expect(state.toasts).toEqual([])
})

test('the places of a commit are the cd calls before it and its own -C, then the session folder', () => {
  expect(commitPlaces('git log')).toEqual([])
  expect(commitPlaces('cd -- /a && git commit -qm x')).toEqual([['-C', '/a'], []])
  expect(commitPlaces('git add -A && git commit -qm x')).toEqual([[]])
  expect(commitPlaces('cd /a/b && git add -A && git commit -qm x && cd /c')).toEqual([['-C', '/a/b'], []])
  expect(commitPlaces('cd "/my repo"; git -c user.name="A B" -C sub --no-pager commit -qm x')).toEqual([['-C', '/my repo', '-C', 'sub'], []])
  expect(commitPlaces('(cd ~/work/x && git commit -qm x)', '/home/me')).toEqual([['-C', '/home/me/work/x'], []])
  expect(commitPlaces('git -C a commit -qm x; git -C b commit -qm y; git -C a commit -qm z')).toEqual([['-C', 'a'], ['-C', 'b'], []])
  expect(commitPlaces(Array.from({ length: 60 }, (_, i) => `git -C r${i} commit -qm x`).join('; '))).toHaveLength(21)
})

test('a new session forgets a review and a waiting note', async ($, on) => {
  const { run, skill } = setup($, on)
  await skill('code-review')
  await $.session.end({ reason: 'clear', sessionId: 's', resume: { id: 's' } })
  expect(await run()).toEqual([note(LOUD)])

  await $.session.end({ reason: 'clear', sessionId: 's', resume: { id: 's' } })
  await skill('code-review')
  expect(await run()).toBeUndefined()
})

test('the hashes and the line counts come from git commit output', () => {
  expect(printed('[main (root-commit) abcdef1] Init\n 3 files changed, 40 insertions(+)\n')).toEqual([{ sha: 'abcdef1', lines: 40 }])
  expect(printed('[detached HEAD 1234abc] A\n 1 file changed, 2 deletions(-)\n[detached HEAD 5678def] B\n 1 file changed, 3 insertions(+)\n')).toEqual([{ sha: '1234abc', lines: 2 }, { sha: '5678def', lines: 3 }])
  expect(printed('nothing to commit, working tree clean\n')).toEqual([])
  // What git show --stat prints after it is not counted again.
  expect(printed('[main abcdef1] Add\n 1 file changed, 20 insertions(+)\ncommit abcdef1\n a.ts | 20 +++\n 1 file changed, 20 insertions(+)\n')).toEqual([{ sha: 'abcdef1', lines: 20 }])
})
