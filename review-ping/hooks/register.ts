import type { EngineInterface, Register } from 'claude-code'

// shortcut: one fixed size, and docs count as much as code; make it an option if small or docs-only commits ping too often.
const MIN_LINES = 30
// code-review, security-review, a code-reviewer agent and the like.
const REVIEW = /review/i

// What a command committed: how to name it, the lines changed, and the git command that shows it.
export type Commit = { name: string; lines: number; show: string }

export const note = ({ name, lines, show }: Commit) =>
  `review-ping: an automatic note the user does not see. You made ${name} with ${lines} changed lines, and no review ran since the commit before. Before you call the work done, review it: use a code review skill or reviewer agent if you have one, such as code-review; otherwise read \`${show}\` and look for bugs, missed cases and leftovers. Skip this if the user asked for no review.`

// git commit prints "[main abc1234] message", then " 2 files changed, 31 insertions(+), 4 deletions(-)".
// A root commit or a detached HEAD puts more words before the hash, so the hash is the last word in the brackets.
export function printed(output: string) {
  const commits: { sha: string; lines: number }[] = []
  // Only the count right under a hash is the commit's: the same command can print more of them, such as with git show --stat.
  let isCounted = true
  for (const [, sha, added, removed] of output.matchAll(/^(?:\[[^\]\n]* ([0-9a-f]{7,40})\] | \d+ files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?)/gm)) {
    const last = commits.at(-1)
    if (sha) commits.push({ sha, lines: 0 })
    else if (last && !isCounted) last.lines = Number(added ?? 0) + Number(removed ?? 0)
    isCounted = !sha
  }
  return commits
}

// The same section is in session-meter, copied: a mod must work without the others, and mods cannot import each other.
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

// The files and lines of one commit; an amend counts only what it changed. A merge shows no file of its own. Undefined when
// git gives no answer. A row is "added<TAB>removed<TAB>path"; a binary file shows "-" and counts 0.
const measure = async ($: EngineInterface, at: Place, { hash, amended }: { hash: string; amended?: string }) => {
  const r = await git($, at, ['diff-tree', '-r', '-M', '--numstat', ...(amended ? [amended, hash] : ['--root', '--no-commit-id', hash])])
  if (r?.exitCode !== 0) return undefined
  const rows = r.stdout.split('\n').filter(Boolean).map(row => row.split('\t'))
  return { files: rows.length, lines: rows.reduce((n, [added, removed]) => n + (Number(added) || 0) + (Number(removed) || 0), 0) }
}

// What a command committed, undefined when nothing: the commits HEAD's log tells of, and those only git's output does, such as
// one in a folder that a variable names. A commit that changed no file, such as an amend of the message alone, is left out.
async function made($: EngineInterface, places: readonly Place[], output: string): Promise<Commit | undefined> {
  const found = await Promise.all(places.map(async at => Promise.all((await commitsSince($, at)).map(async c => ({ ...c, size: await measure($, at, c) })))))
  // Two of the folders can be in one repository.
  const own = [...new Map(found.flat().filter(c => c.size).map(c => [c.hash, c])).values()].reverse()
  const all = [
    ...printed(output).filter(p => !own.some(c => c.hash.startsWith(p.sha))).map(p => ({ ...p, from: undefined })),
    ...own.flatMap(c => (c.size?.files ? [{ sha: c.short, lines: c.size.lines, from: c.amended }] : [])),
  ]
  const last = all.at(-1)
  if (!last) return undefined
  const show = all.length === 1 && last.from ? `git diff ${last.from.slice(0, 12)} ${last.sha}` : `git show ${all.map(c => c.sha).join(' ')}`
  return { name: all.length === 1 ? `commit ${last.sha}` : `${all.length} commits up to ${last.sha}`, lines: all.reduce((n, c) => n + c.lines, 0), show }
}

export const register: Register = on => {
  // A review covers the next commit, even with edits in between; every commit clears it.
  let isReviewed = false
  // A review run while a note waits answers that note: it looks back at the noted commit, so it covers nothing ahead.
  // A note waits until the next commit, so a skipped note cannot eat a later review.
  let isNoted = false
  const review = () => {
    if (isNoted) isNoted = false
    else isReviewed = true
  }
  const ran = (r: { deny?: string; isError?: boolean }) => r.deny === undefined && !r.isError

  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    const r = await next(e)
    if (ran(r) && !e.agentId && REVIEW.test(e.skill)) review()
    return r
  })

  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    const r = await next(e)
    if (ran(r) && !e.agentId && REVIEW.test(e.subagent_type ?? '')) review()
    return r
  })

  on('prompt.submit', async ($, e, next) => {
    if (REVIEW.test(e.command?.name ?? '')) review()
    return next(e)
  })

  // A subagent that commits is not told to review: it often cannot, and the main thread reviews its work.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    // Only a command that names a commit pays for the git calls.
    const places = e.agentId ? [] : await headsBefore($, e.command).catch(() => [])
    const r = await next(e)
    if (r.deny !== undefined || e.agentId) return r
    // A command that failed can still have committed, such as one whose push is refused.
    const stdout = (r.result as { stdout?: unknown } | null)?.stdout
    const commit = commitPlaces(e.command).length ? await made($, places, typeof stdout === 'string' ? stdout : '') : undefined
    if (!commit) return r
    const wasReviewed = isReviewed
    isReviewed = isNoted = false
    if (wasReviewed || commit.lines < MIN_LINES) return r
    isNoted = true
    $.ui.toast(`${commit.name} changed ${commit.lines} lines with no review; Claude was asked to review it`)
    return { ...r, context: [...(r.context ?? []), note(commit)] }
  })

  on('session.end', async ($, e, next) => ((isReviewed = isNoted = false), next(e)))
}
