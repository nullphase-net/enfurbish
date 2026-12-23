import { expect, mock, test } from 'claude-code/testing'
import type { On, RenderElement } from 'claude-code'

import { NO_READER, READER_BACK, REMIND_AFTER_MS, reminder } from './register'

const VOCAB = { context: 'VOCAB', terms: ['es: la red — network', 'km: ទឹក (teuk) — water'], date: '2026-01-05' }

const typed = { text: 'hi', wait: false, origin: { kind: 'composer' } } as const
const phone = { text: 'hi', wait: false, origin: { kind: 'bridge' } } as const
const tick = { text: 'say tick', wait: false, origin: { kind: 'scheduled-trigger' } } as const
const headless = { text: 'probe', wait: false, origin: { kind: 'sdk' } } as const
const notice = { text: 'task done', wait: false, origin: { kind: 'task-notification' } } as const
const synthetic = { text: 'Tool loaded.', wait: false, origin: { kind: 'unclassified' } } as const

const BAND = {
  plugin: 'pastiche',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 10 }, view: {},
  },
} as const

type Child = { exitCode: number; out: unknown }

// Beneath the mod: the engine's own answers, and fakes of the two children it runs:
// `child` answers the brief, `ledger` the hourly question of what is still owed.
function engine(on: On, child: Child = { exitCode: 0, out: VOCAB }, ledger: Child = { exitCode: 0, out: { terms: VOCAB.terms } }) {
  const runs: (readonly string[])[] = []
  const asked: unknown[] = []
  const contexts: (readonly string[] | undefined)[] = []
  const flags: unknown[] = []
  const clock = mock.clock(on)
  on('classic.SessionStart', async ($, e) => {
    flags.push((e as { pastiche_deferred?: unknown }).pastiche_deferred)
    return {}
  })
  on('process.run', async ($, e) => {
    const isAsk = e.argv.at(-1) === '--still-due'
    if (isAsk) asked.push(JSON.parse(e.init?.stdin as string))
    else runs.push(e.argv)
    const { exitCode, out } = isAsk ? ledger : child
    return {
      value: {
        exitCode, stdout: JSON.stringify(out), stderr: '',
        isStdoutTruncated: false, isStderrTruncated: false,
      },
    }
  })
  on('session.id', async () => ({ value: 'sid' }))
  on('prompt.submit', async ($, e) => {
    contexts.push(e.context)
    return { text: e.text, context: e.context }
  })
  on('ui.render', { component: 'AbovePrompt' }, async ($, e) => {
    const { Text } = $.ui.resolve(e)
    return h(Text, {}, 'engine') as RenderElement
  })
  return { runs, asked, contexts, flags, clock }
}

test('SessionStart tells the settings hook beneath to leave the vocabulary to the mod', async ($, on) => {
  const { flags } = engine(on)
  await $.classic.SessionStart({ source: 'startup' })
  expect(flags).toEqual([true])
})

test('the first typed prompt carries the vocabulary, and only the first', async ($, on) => {
  const { runs, contexts } = engine(on)
  await $.classic.SessionStart({ source: 'startup' })
  await $.prompt.submit(typed)
  await $.prompt.submit(typed)
  expect(contexts).toEqual([['VOCAB'], undefined])
  expect(runs.length).toBe(1)
  expect(runs[0]?.at(-1)).toBe('--vocabulary')
})

test("a schedule's prompt gets no vocabulary, and once the context has it, the no-reader line", async ($, on) => {
  const { runs, contexts } = engine(on)
  await $.classic.SessionStart({ source: 'startup' })
  await $.prompt.submit(tick)
  expect(runs.length).toBe(0)
  await $.prompt.submit(typed)
  await $.prompt.submit(tick)
  expect(contexts).toEqual([undefined, ['VOCAB'], [NO_READER]])
})

test("a claude -p or SDK prompt gets no vocabulary and counts nothing, and once the context has it, the no-reader line", async ($, on) => {
  const { runs, contexts } = engine(on)
  await $.classic.SessionStart({ source: 'startup' })
  await $.prompt.submit(headless)
  await $.prompt.submit(headless)
  expect(runs.length).toBe(0)
  await $.prompt.submit(typed)
  await $.prompt.submit(headless)
  expect(contexts).toEqual([undefined, undefined, ['VOCAB'], [NO_READER]])
})

test('a compaction owes the vocabulary to the next typed prompt, not to a tick', async ($, on) => {
  const { runs, contexts } = engine(on)
  await $.classic.SessionStart({ source: 'startup' })
  await $.prompt.submit(typed)
  await $.classic.SessionStart({ source: 'compact' })
  await $.prompt.submit(tick)
  await $.prompt.submit(typed)
  expect(contexts).toEqual([['VOCAB'], undefined, ['VOCAB']])
  expect(runs.length).toBe(2)
})

// A loop's ticks muted the brief, and every typed prompt after carried no pastiche
// line, so the suppression stayed the newest one with the user back at the keyboard.
test('the first typed prompt after a no-reader line lifts it, once', async ($, on) => {
  const { runs, contexts } = engine(on)
  await $.classic.SessionStart({ source: 'startup' })
  await $.prompt.submit(typed)
  await $.prompt.submit(tick)
  await $.prompt.submit(tick)
  await $.prompt.submit(typed)
  await $.prompt.submit(typed)
  await $.prompt.submit(tick)
  await $.prompt.submit(phone)
  expect(contexts).toEqual([['VOCAB'], [NO_READER], [NO_READER], [READER_BACK], undefined, [NO_READER], [READER_BACK]])
  expect(runs.length).toBe(1)
})

// A loop's background-task notification and a synthetic turn each took the full brief
// and counted as a showing while nobody read. Neither attests a reader, so neither
// settles the debt nor lifts a no-reader line; both pass through untouched.
test('a notification or an unclassified turn neither takes the vocabulary nor lifts a no-reader line', async ($, on) => {
  const { runs, contexts } = engine(on)
  await $.classic.SessionStart({ source: 'startup' })
  await $.prompt.submit(notice)
  await $.prompt.submit(synthetic)
  expect(runs.length).toBe(0)
  await $.prompt.submit(phone)
  await $.prompt.submit(tick)
  await $.prompt.submit(notice)
  await $.prompt.submit(synthetic)
  await $.prompt.submit(typed)
  expect(contexts).toEqual([undefined, undefined, ['VOCAB'], [NO_READER], undefined, undefined, [READER_BACK]])
  expect(runs.length).toBe(1)
})

test('a compaction after a no-reader line owes the full vocabulary, not the lifting line', async ($, on) => {
  const { runs, contexts } = engine(on)
  await $.classic.SessionStart({ source: 'startup' })
  await $.prompt.submit(typed)
  await $.prompt.submit(tick)
  await $.classic.SessionStart({ source: 'compact' })
  await $.prompt.submit(typed)
  expect(contexts).toEqual([['VOCAB'], [NO_READER], ['VOCAB']])
  expect(runs.length).toBe(2)
})

const MIN = 60_000
const REMIND = reminder(VOCAB.terms)

test('a typed prompt an hour after the last pastiche line names the terms still due, once an hour', async ($, on) => {
  const { runs, asked, contexts, clock } = engine(on)
  expect(REMIND).toContain('Still due, by the ledger: es: la red, km: ទឹក (teuk). ')
  await $.classic.SessionStart({ source: 'startup' })
  await $.prompt.submit(typed)
  await clock.advance(REMIND_AFTER_MS - MIN)
  await $.prompt.submit(typed)
  await clock.advance(MIN)
  await $.prompt.submit(phone)
  await clock.advance(30 * MIN)
  await $.prompt.submit(typed)
  await clock.advance(30 * MIN)
  await $.prompt.submit(typed)
  expect(contexts).toEqual([['VOCAB'], undefined, [REMIND], undefined, [REMIND]])
  expect(runs.length).toBe(1)
  const ask = { terms: VOCAB.terms, since: VOCAB.date }
  expect(asked).toEqual([ask, ask])
})

// The reminder named the brief's list as it stood, so 107 of 149 named a term the session
// had used since (symbion 896021-8b3).
test('the reminder names what the ledger still owes, not what the brief listed', async ($, on) => {
  const ledger = { exitCode: 0, out: { terms: VOCAB.terms.slice(1) } }
  const { contexts, clock } = engine(on, undefined, ledger)
  await $.classic.SessionStart({ source: 'startup' })
  await $.prompt.submit(typed)
  await clock.advance(REMIND_AFTER_MS)
  await $.prompt.submit(typed)
  expect(contexts).toEqual([['VOCAB'], [reminder(VOCAB.terms.slice(1))]])
})

test('with every term used there is no reminder, and the ledger is asked once an hour', async ($, on) => {
  const { asked, contexts, clock } = engine(on, undefined, { exitCode: 0, out: { terms: [] } })
  await $.classic.SessionStart({ source: 'startup' })
  await $.prompt.submit(typed)
  await clock.advance(REMIND_AFTER_MS)
  await $.prompt.submit(typed)
  await $.prompt.submit(typed)
  expect(contexts).toEqual([['VOCAB'], undefined, undefined])
  expect(asked.length).toBe(1)
})

test('a failed look at the ledger reminds of nothing, and the next typed prompt asks again', async ($, on) => {
  const { asked, contexts, clock } = engine(on, undefined, { exitCode: 1, out: '' })
  await $.classic.SessionStart({ source: 'startup' })
  await $.prompt.submit(typed)
  await clock.advance(REMIND_AFTER_MS)
  await $.prompt.submit(typed)
  await $.prompt.submit(typed)
  expect(contexts).toEqual([['VOCAB'], undefined, undefined])
  expect(asked.length).toBe(2)
})

test('only a reader is reminded, and a lifted no-reader line restarts the hour', async ($, on) => {
  const { contexts, clock } = engine(on)
  await $.classic.SessionStart({ source: 'startup' })
  await $.prompt.submit(typed)
  await clock.advance(2 * REMIND_AFTER_MS)
  await $.prompt.submit(notice)
  await $.prompt.submit(synthetic)
  await $.prompt.submit(tick)
  await $.prompt.submit(typed)
  await clock.advance(REMIND_AFTER_MS - MIN)
  await $.prompt.submit(typed)
  expect(contexts).toEqual([['VOCAB'], undefined, undefined, [NO_READER], [READER_BACK], undefined])
})

test('nothing to teach is never reminded', async ($, on) => {
  const none = engine(on, { exitCode: 0, out: {} })
  await $.classic.SessionStart({ source: 'startup' })
  await $.prompt.submit(typed)
  await none.clock.advance(2 * REMIND_AFTER_MS)
  await $.prompt.submit(typed)
  expect(none.contexts).toEqual([undefined, undefined])
})

test('a brief with no due terms (an empty ledger) is never reminded', async ($, on) => {
  const empty = engine(on, { exitCode: 0, out: { context: 'VOCAB', terms: [] } })
  await $.classic.SessionStart({ source: 'startup' })
  await $.prompt.submit(typed)
  await empty.clock.advance(2 * REMIND_AFTER_MS)
  await $.prompt.submit(typed)
  expect(empty.contexts).toEqual([['VOCAB'], undefined])
})

test('after a compaction the brief restarts the hour', async ($, on) => {
  const { contexts, clock } = engine(on)
  await $.classic.SessionStart({ source: 'startup' })
  await $.prompt.submit(typed)
  await clock.advance(2 * REMIND_AFTER_MS)
  await $.classic.SessionStart({ source: 'compact' })
  await $.prompt.submit(typed)
  await clock.advance(REMIND_AFTER_MS - MIN)
  await $.prompt.submit(typed)
  expect(contexts).toEqual([['VOCAB'], ['VOCAB'], undefined])
})

test('nothing to teach settles the debt', async ($, on) => {
  const { runs, contexts } = engine(on, { exitCode: 0, out: {} })
  await $.classic.SessionStart({ source: 'startup' })
  await $.prompt.submit(typed)
  await $.prompt.submit(typed)
  await $.prompt.submit(tick)
  expect(contexts).toEqual([undefined, undefined, undefined])
  expect(runs.length).toBe(1)
})

test('a failed run leaves the debt for the next typed prompt', async ($, on) => {
  const { runs, contexts } = engine(on, { exitCode: 1, out: '' })
  await $.classic.SessionStart({ source: 'startup' })
  await $.prompt.submit(typed)
  await $.prompt.submit(typed)
  expect(contexts).toEqual([undefined, undefined])
  expect(runs.length).toBe(2)
})

test('the band shows the terms the session was given, and nothing before', async ($, on) => {
  engine(on)
  for (const surface of ['terminal', 'desktop'] as const) {
    const before = await $.ui.mount({ ...BAND, surface })
    expect((await before.find({ type: 'Text' }))?.text).toBe('engine')
  }
  await $.classic.SessionStart({ source: 'startup' })
  await $.prompt.submit(typed)
  for (const surface of ['terminal', 'desktop'] as const) {
    const band = await $.ui.mount({ ...BAND, surface })
    expect((await band.find({ type: 'Text' }))?.text).toBe(VOCAB.terms.join('\n'))
  }
})
