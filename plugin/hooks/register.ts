// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Relevo authors
import type { EngineInterface, Register } from 'claude-code'

// One slash command, /relevo, that answers by itself without a model turn; and a notice when a
// turn stops on a rate limit. Every subcommand lives under /relevo, so a Claude Code built-in can
// never collide with ours. The CLI (bin/relevo) does all the work; this module passes it the
// session's environment and shows what it printed. Nothing here ever switches accounts on its
// own: only the person's /relevo switch does, or their "Switch to <name>" in the limit picker,
// which is off unless they turn on the limit_picker setting.

const CLI = 'relevo'
// What /relevo runs inside a session besides `switch`, which is handled below. Never `run`/
// `<name>` (that would start a nested Claude Code) or `add` (a browser sign-in belongs in a
// terminal). Must equal IN_SESSION in bin/relevo; test/run.sh checks that it does.
const IN_SESSION = ['account', 'default', 'list', 'rename', 'names', 'new', 'fix', 'shell', 'install', 'help']
// An account name, as bin/relevo's NAME_RE: never an option, so a typed word can't pass flags.
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/
const SWITCH_USAGE = `usage: /${CLI} switch <name>   (${CLI} list shows the names)`
const STAY = 'Stay on this account'
const ANYWAY = 'Switch anyway'
const ADD = 'Add the line'
const NOT_NOW = 'Not now'

// Runs the CLI with the session's environment (session id, Claude's process id, project dir)
// on top of Claude Code's own, so it knows which profile and session it serves.
async function relevo($: EngineInterface, args: readonly string[], warnDays: string) {
  const env = await $.process.hookEnv()
  const run = await $.process.run([`${env.CLAUDE_PLUGIN_ROOT}/bin/${CLI}`, ...args], {
    env: { ...env, RELEVO_WARN_DAYS: warnDays },
    timeoutMs: 60_000,
  })
  const text = `${run.stdout}${run.stderr}`.trim() || `${CLI} exited with code ${run.exitCode}`
  return { code: run.exitCode, text, pid: env.CLAUDE_PID }
}

// Close this session once the command has answered; the relevo wrapper that started it then
// reopens the same conversation on the other account. /exit is the normal way out.
function closeSoon($: EngineInterface, pid: string | undefined) {
  $.clock.after(300, () => {
    $.command.run({ command: 'exit' }).catch(() => {
      if (/^\d+$/.test(pid ?? '')) void $.process.run(['kill', '-TERM', pid as string])
    })
  })
}

// Offer to make plain `claude` start through relevo (relevo shell --add). Asked only when the CLI
// says the line is absent and it knows the file; only the person's "Add the line" writes it.
async function offerShellLine($: EngineInterface, warnDays: string, why: string) {
  const st = await relevo($, ['_shell'], warnDays)
  const [state, ...file] = st.text.split(' ')
  if (st.code !== 0 || state !== 'absent' || file.length === 0) return ''
  const pick = await $.ui
    .ask(`${why} This adds one line to ${file.join(' ')}; relevo shell --remove takes it out.`, {
      header: 'Shell line',
      options: [ADD, NOT_NOW],
    })
    .catch(() => NOT_NOW)
  if (pick !== ADD) return ''
  return (await relevo($, ['shell', '--add'], warnDays)).text
}
const withOffer = (text: string, extra: string) => (extra ? `${text}\n${extra}` : text)

// /relevo switch <name>: exactly one account name, nothing else. The CLI checks and writes the
// switch request; at a usage limit (exit 4) the person decides, never this module, and only
// their "Switch anyway" adds --anyway.
async function switchTo($: EngineInterface, words: readonly string[], warnDays: string) {
  if (words.length !== 1 || !NAME.test(words[0])) return SWITCH_USAGE
  const name = words[0]
  let ran = await relevo($, ['_switch', name], warnDays)
  if (ran.code === 4) {
    const pick = await $.ui
      .ask(`${ran.text} Switch anyway?`, { header: 'Usage limit', options: [STAY, ANYWAY] })
      .catch(() => STAY)
    if (pick !== ANYWAY) return `${ran.text} Staying on this account.`
    ran = await relevo($, ['_switch', name, '--anyway'], warnDays)
  }
  if (ran.code === 0) closeSoon($, ran.pid)
  // Exit 5: this session can't reopen itself, and plain claude doesn't go through relevo yet.
  if (ran.code === 5) {
    const why = 'Make plain `claude` start through Relevo, so /relevo switch reopens by itself next time?'
    return withOffer(ran.text, await offerShellLine($, warnDays, why))
  }
  return ran.text
}

type LimitOffer = { notice: string; name?: string; question?: string }

// What `relevo _limited --pick` printed: the notice, and maybe a "pick<TAB><name><TAB><question>"
// line. The offer stands only if the name is an account name and the question one plain line;
// otherwise there is just the notice.
function limitOffer(text: string): LimitOffer {
  const lines = text.split('\n')
  const at = lines.findIndex(l => l.startsWith('pick\t'))
  if (at < 0) return { notice: text }
  const notice = lines.filter((_, i) => i !== at).join('\n').trim()
  const [, name = '', question = '', ...rest] = lines[at].split('\t')
  if (rest.length > 0 || !NAME.test(name) || !question.trim()) return { notice }
  return { notice, name, question: question.trim() }
}

function postNotice($: EngineInterface, text: string) {
  $.ui.log(text)
  void $.ui.notify(text, { title: 'Relevo' }).catch(() => undefined)
}

// The limit picker: Switch or Stay. Only the exact "Switch to <name>" switches; Stay, a closed
// question, free text or a run with no one to ask leave the notice instead.
async function askToSwitch($: EngineInterface, offer: Required<LimitOffer>, warnDays: string) {
  const go = `Switch to ${offer.name}`
  const pick = await $.ui
    .ask(offer.question, { header: 'Usage limit', options: [go, STAY] })
    .catch(() => STAY)
  if (pick !== go) return postNotice($, offer.notice)
  $.ui.log(await switchTo($, [offer.name], warnDays))
}

export const register: Register = (on, options) => {
  const days = Number(options.warn_days)
  const warnDays = Number.isInteger(days) && days > 0 ? String(days) : '5'
  const picker = options.limit_picker === true

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: CLI,
      description: 'Accounts: switch, account, default, list, rename, names, shell, install',
      argumentHint: 'switch <name> | account | default [<name>] | list | rename <name> <new> | names | shell | install',
    })
    // Save the plugin's settings for the terminal CLI, and keep the copy on PATH current.
    void relevo($, ['_sync'], warnDays).catch(() => undefined)
    return next(e)
  })

  on('command.run', { command: CLI }, async ($, e) => {
    const args = e.args.trim().split(/\s+/).filter(Boolean)
    const sub = args[0] ?? 'help'
    if (sub === 'switch') {
      return { text: await switchTo($, args.slice(1), warnDays), isTextDisplayOnly: true }
    }
    if (!IN_SESSION.includes(sub)) {
      return {
        text: `/${CLI} ${sub} does not run inside a session. In a terminal:  ${CLI} ${e.args.trim()}`,
        isTextDisplayOnly: true,
      }
    }
    const ran = await relevo($, args.length ? args : ['help'], warnDays)
    if (sub === 'install' && args.length === 1 && ran.code === 0) {
      const why =
        'Also make plain `claude` start through Relevo? New sessions then open the account you last switched to, and /relevo switch always reopens in place.'
      return { text: withOffer(ran.text, await offerShellLine($, warnDays, why)), isTextDisplayOnly: true }
    }
    return { text: ran.text, isTextDisplayOnly: true }
  })

  // A turn ended on a rate limit: say where the conversation could continue. With the limit
  // picker on, ask instead; the question waits for the person without holding up the stop.
  on('classic.StopFailure', async ($, e, next) => {
    if (e.error === 'rate_limit') {
      try {
        const ran = await relevo($, picker ? ['_limited', '--pick'] : ['_limited'], warnDays)
        const offer = limitOffer(ran.text)
        if (picker && offer.name && offer.question) {
          void askToSwitch($, offer as Required<LimitOffer>, warnDays).catch(() => undefined)
        } else {
          postNotice($, offer.notice)
        }
      } catch {
        // a notice is best effort; the stop itself is Claude Code's to report
      }
    }
    return next(e)
  })
}
