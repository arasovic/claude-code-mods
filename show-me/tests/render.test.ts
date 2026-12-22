import { expect, mock, test } from 'claude-code/testing'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

for (const hasChrome of [true, false])
  test(`mmdc draws in a browser that finds no host, ${hasChrome ? 'in the installed Chrome' : "in puppeteer's own browser"}`, async ($, on) => {
    const clock = mock.clock(on)
    const written = new Map<string, string>()
    const runs: string[][] = []
    on('turn.complete', (_$, e) => ({ text: e.answer }) as never)
    on('env.get', () => ({ value: '/tmp' }) as never)
    on('ui.open', () => ({ value: { isPlaced: true } }) as never)
    on('fs.list', () => ({ value: [] }) as never)
    on('fs.exists', (_$, e) => ({ value: hasChrome && e.path === CHROME }) as never)
    on('fs.write', (_$, e) => (written.set(e.path, e.text), { value: undefined }) as never)
    on('fs.read', () => ({ deny: 'no file' }) as never)
    on('process.run', (_$, e) => (runs.push([...e.argv]), { value: { exitCode: 0, stdout: '', stderr: '' } }) as never)

    const answer = '```mermaid\nflowchart LR\n  A@{ img: "http://127.0.0.1/x" }\n```\n'
    await $.turn.complete({ turnId: 't1', reason: 'answer', answer } as never)
    await clock.advance(1)

    const mmdc = runs.find(command => command[0] === 'mmdc')!
    const config = JSON.parse(written.get(mmdc[mmdc.indexOf('-p') + 1]!)!)
    expect(config.args).toEqual([
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ])
    expect(config.executablePath).toBe(hasChrome ? CHROME : undefined)
  })
