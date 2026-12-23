import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { PasticheVocabulary } from '../types'

// Owed: the context lacks the vocabulary, so the next prompt with a reader
// gets it. Given: the context has it. Muted: it has it, and the newest pastiche
// line says nobody reads. None: nothing to teach.
// Terms: the due list the last given prompt carried, for the band.
// ShownAt: when a prompt last carried a pastiche line a reader saw, in epoch ms.
// BriefedOn: the brief's date, which tells a term used since from one still owed.
const vocabulary = atom({ plugin: 'pastiche', key: 'vocabulary' } as const, 'owed' as PasticheVocabulary)
const terms = atom({ plugin: 'pastiche', key: 'terms' } as const, [] as readonly string[])
const shownAt = atom({ plugin: 'pastiche', key: 'shownAt' } as const, 0)
const briefedOn = atom({ plugin: 'pastiche', key: 'briefedOn' } as const, '')

// A brief on the first typed prompt, then hours of typed prompts with no pastiche line:
// a multi-hour build wove no term though one due term had a plain opening (symbion 277079-7f3).
export const REMIND_AFTER_MS = 60 * 60_000
// "Since the last vocabulary line" read as the session's own recap, which moves no clock here.
export const reminder = (owed: readonly string[]): string =>
  `pastiche: an hour or more since this hook last spoke. Still due, by the ledger: ${owed.map(t => t.split(' — ')[0]).join(', ')}. ` +
  'The brief earlier in this context still applies.'

export const NO_READER =
  'pastiche: nobody reads this turn as it happens (a /loop, a routine, or a `claude -p` or SDK run). ' +
  'Weave in no vocabulary and run no pastiche writes this turn, unless the user writes to you during it.'

// Without it the suppression stayed the newest pastiche line through every typed
// prompt after a loop, and seven of eight attended replies in one session wove nothing.
export const READER_BACK =
  'pastiche: the user typed this prompt, so someone reads again. The vocabulary brief earlier in this context applies from this turn on.'

export const register: Register = on => {
  // Every SessionStart (startup, resume, clear, compact) leaves a context without
  // the vocabulary. The flag tells pastiche's settings hook beneath to leave it to
  // this mod; where no mod loads, that hook injects as it always did.
  on('classic.SessionStart', async ($, e, next) => {
    await update($, vocabulary, () => 'owed')
    return next({ ...e, pastiche_deferred: true } as typeof e)
  })

  // The settings hook cannot tell a /loop tick or a `claude -p` prompt from a typed
  // one: on 2.1.293 its payload carries no `source` for any. `e.origin` can.
  on('prompt.submit', async ($, e, next) => {
    const state = await read($, vocabulary)
    if (e.origin.kind === 'scheduled-trigger' || e.origin.kind === 'sdk') {
      if (state !== 'given' && state !== 'muted') return next(e)
      await update($, vocabulary, () => 'muted')
      return next({ ...e, context: [...(e.context ?? []), NO_READER] })
    }
    // Only the user at a keyboard or a phone attests a reader. A task's notification, a
    // peer or an unclassified synthetic turn attests nobody: in a loop such turns took the
    // full brief and counted as a showing, with the operator asleep.
    if (e.origin.kind !== 'composer' && e.origin.kind !== 'bridge') return next(e)
    const now = await $.clock.now()
    if (state === 'muted') {
      await update($, vocabulary, () => 'given')
      await update($, shownAt, () => now)
      return next({ ...e, context: [...(e.context ?? []), READER_BACK] })
    }
    if (state === 'given') {
      const shown = await read($, terms)
      if (!shown.length || now - (await read($, shownAt)) < REMIND_AFTER_MS) return next(e)
      const run = await $.process.run(
        ['bun', 'run', `${$.plugin.root}/hooks/session-start.ts`, '--still-due'],
        { stdin: JSON.stringify({ terms: shown, since: await read($, briefedOn) }), timeoutMs: 10_000 },
      )
      if (run.exitCode !== 0) return next(e) // the next prompt tries again
      const owed = (JSON.parse(run.stdout) as { terms?: string[] }).terms ?? []
      await update($, shownAt, () => now)
      return next(owed.length ? { ...e, context: [...(e.context ?? []), reminder(owed)] } : e)
    }
    if (state !== 'owed') return next(e)
    const run = await $.process.run(
      ['bun', 'run', `${$.plugin.root}/hooks/session-start.ts`, '--vocabulary'],
      { stdin: JSON.stringify({ session_id: await $.session.id() }), timeoutMs: 10_000 },
    )
    if (run.exitCode !== 0) return next(e) // still owed: the next prompt tries again
    const out = JSON.parse(run.stdout) as { context?: string; terms?: string[]; date?: string }
    if (typeof out.context !== 'string') {
      await update($, vocabulary, () => 'none') // nothing to teach
      return next(e)
    }
    await update($, vocabulary, () => 'given')
    await update($, terms, () => out.terms ?? [])
    await update($, briefedOn, () => out.date ?? '')
    await update($, shownAt, () => now)
    return next({ ...e, context: [...(e.context ?? []), out.context] })
  }).catch(($, e, next) => next(e)) // a failure costs the prompt its vocabulary, never the prompt

  // Exposure without filler: the due terms stay in view whether or not the work
  // gives the session an opening for them. Drawing is not use; nothing is stamped.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const shown = await read($, terms)
    if (e.props.hasSurvey || !shown.length) return next(e)
    const { Text } = $.ui.resolve(e)
    return <Text dimColor wrap="truncate-end">{shown.join('\n')}</Text>
  })
}
