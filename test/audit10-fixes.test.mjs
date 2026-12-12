/**
 * Round-10 audit regressions.
 *
 * Four defects found while auditing every line of this plugin:
 *   1. the Windows-toast helper interpolated JSON into a PowerShell -Command,
 *      so a `$(...)` or bare quote in an issue title executed as code;
 *   2. github_watch_ack resolved the watcher with `${kind}:${repo}#${session}`,
 *      which never matches an autoSession task (it runs in a brand-new
 *      conversation), so every automatic fix reported "当前会话没有守";
 *   3. that same ack read the item cursor *before* adding the label, so the
 *      stored watermark was older than the write it just made and the item
 *      woke the session again;
 *   4. the startup timer and the interval timer could poll the same watcher
 *      concurrently, waking twice for one item.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { apply, __test } from '../lib/index.js'
import * as S from '../lib/state.js'

const { psStringLiteral, watcherMatchesSession, watcherId, pollOnce, POLL_INFLIGHT } = __test

/* --------------------------------------------------- 1. PowerShell literals */

test('psStringLiteral keeps quotes and $() inert for PowerShell', () => {
  const hostile = `fix: "quoted" $(Start-Process calc) \u0060whoami\u0060 '; rm -rf /`
  const literal = psStringLiteral(hostile)
  assert.ok(literal.startsWith("'") && literal.endsWith("'"), 'single-quoted literal')
  // Every inner single quote must be doubled, which is the only escape a
  // single-quoted PowerShell string needs. `${...}` interpolation is inert.
  assert.equal(literal.slice(1, -1), hostile.replace(/'/g, "''"))
  // A lone quote would end the literal early and hand the rest to PowerShell
  // as code; walking the body proves no such boundary exists.
  const body = literal.slice(1, -1)
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] !== "'") continue
    assert.equal(body[i + 1], "'", 'every inner quote is doubled')
    i += 1
  }
  // Round-trip: undoing the escape must give back the original text exactly.
  assert.equal(body.replace(/''/g, "'"), hostile)
})

test('psStringLiteral strips control characters that would break the command line', () => {
  const literal = psStringLiteral('a\r\nb\tc\u0007d')
  assert.equal(literal, "'a  b c d'")
})

test('psStringLiteral caps the value so one title cannot flood the toast command', () => {
  const literal = psStringLiteral('x'.repeat(500))
  assert.equal(literal.length, 242)
})

/* ------------------------------------------------- 2. ack watcher resolution */

test('watcherMatchesSession accepts the watcher session and every pinned auto-session', () => {
  const watcher = { repo: 'o/r', sessionId: 'sess-owner', pinnedSessions: ['sess-auto-1', 'sess-auto-2'] }
  assert.equal(watcherMatchesSession('o/r', 'sess-owner', watcher), true)
  assert.equal(watcherMatchesSession('o/r', 'sess-auto-2', watcher), true)
  assert.equal(watcherMatchesSession('o/r', 'sess-stranger', watcher), false)
  assert.equal(watcherMatchesSession('o/other', 'sess-owner', watcher), false)
  assert.equal(watcherMatchesSession('o/r', 'sess-owner', { ...watcher, enabled: false }), false)
})

test('github_watch_ack finds an auto-session watcher instead of refusing it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-github-ack-'))
  const oldState = process.env.DSH_GITHUB_STATE
  const oldOffline = process.env.DSH_GITHUB_OFFLINE
  process.env.DSH_GITHUB_STATE = dir
  process.env.DSH_GITHUB_OFFLINE = '1'
  try {
    const state = S.emptyState()
    const id = watcherId('github', 'o/r', 'sess-owner')
    state.watchers[id] = {
      id,
      kind: 'issue',
      repo: 'o/r',
      sessionId: 'sess-owner',
      pinnedSessions: ['sess-auto-1'],
      watermarks: {},
      history: [],
      enabled: true,
    }
    assert.equal(S.writeState(state), true)

    const tools = new Map()
    const seen = []
    const ctx = {
      tools: { register: (tool) => { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
      agents: { currentInitiator: () => ({ id: 'sess-auto-1' }) },
      webServer: { register: () => () => {} },
      effect: (fn) => { fn(); return () => {} },
      on() {},
    }
    apply(ctx, {})
    seen.push([...tools.keys()].length)
    const ack = tools.get('github_watch_ack')
    assert.ok(ack, 'ack tool registered')
    const out = await ack.execute({ repo: 'o/r', number: 7 }, { agent: { id: 'sess-auto-1' } })
    // Offline gh cannot label, so the failure must be the label step — the
    // watcher lookup itself has to succeed for the auto-session.
    assert.match(out, /打标签失败/)
    assert.doesNotMatch(out, /当前会话没有守/)
  } finally {
    if (oldState === undefined) delete process.env.DSH_GITHUB_STATE
    else process.env.DSH_GITHUB_STATE = oldState
    if (oldOffline === undefined) delete process.env.DSH_GITHUB_OFFLINE
    else process.env.DSH_GITHUB_OFFLINE = oldOffline
    rmSync(dir, { recursive: true, force: true })
  }
})

/* --------------------------------------------------- 3. watermark freshness */

test('mergePollResult keeps pins added while a poll was in flight', () => {
  const stored = { repo: 'o/r', pinnedSessions: ['sess-auto-1'], watermarks: {} }
  const fresh = { repo: 'o/r', watermarks: {} }
  const merged = S.mergePollResult(stored, fresh)
  assert.deepEqual(merged.pinnedSessions, ['sess-auto-1'])
})

test('mergePollResult unions pins without duplicates and drops the field when empty', () => {
  const merged = S.mergePollResult(
    { repo: 'o/r', pinnedSessions: ['a'], watermarks: {} },
    { repo: 'o/r', pinnedSessions: ['a', 'b'], watermarks: {} },
  )
  assert.deepEqual(merged.pinnedSessions, ['a', 'b'])
  assert.equal('pinnedSessions' in S.mergePollResult({ repo: 'o/r', watermarks: {} }, { repo: 'o/r', watermarks: {} }), false)
})

/* ----------------------------------------------------- 4. one poll per watcher */

test('pollOnce refuses to re-enter a watcher that is already polling', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-github-poll-'))
  const oldState = process.env.DSH_GITHUB_STATE
  const oldOffline = process.env.DSH_GITHUB_OFFLINE
  process.env.DSH_GITHUB_STATE = dir
  process.env.DSH_GITHUB_OFFLINE = '1'
  try {
    const state = S.emptyState()
    const id = watcherId('github', 'o/r', 'sess-owner')
    state.watchers[id] = {
      id, kind: 'issue', repo: 'o/r', sessionId: 'sess-owner',
      watermarks: {}, history: [], enabled: true,
      // Due now: without the guard this poll would really run and stamp
      // lastPoll/lastError, which is what the assertion measures.
      nextAt: new Date(Date.now() - 1000).toISOString(),
    }
    S.writeState(state)

    POLL_INFLIGHT.add(id)
    try {
      await pollOnce({ agents: { get: () => undefined } }, id)
      const after = S.readState()
      assert.equal(after.watchers[id].lastPoll, undefined, 'guard must skip the whole poll')
      assert.equal(after.watchers[id].lastError, undefined, 'guard must skip the network step')
    } finally {
      POLL_INFLIGHT.delete(id)
    }

    // Control: with the guard released the same poll does run — offline gh
    // stamps lastError — so the assertion above cannot pass vacuously.
    await pollOnce({ agents: { get: () => undefined } }, id)
    assert.notEqual(S.readState().watchers[id].lastError, undefined, 'unguarded poll runs')
  } finally {
    if (oldState === undefined) delete process.env.DSH_GITHUB_STATE
    else process.env.DSH_GITHUB_STATE = oldState
    if (oldOffline === undefined) delete process.env.DSH_GITHUB_OFFLINE
    else process.env.DSH_GITHUB_OFFLINE = oldOffline
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pollOnce releases the guard when the poll throws', async () => {
  const id = 'github:o/throw#sess'
  const dir = mkdtempSync(join(tmpdir(), 'dsh-github-throw-'))
  const oldState = process.env.DSH_GITHUB_STATE
  process.env.DSH_GITHUB_STATE = dir
  try {
    writeFileSync(join(dir, 'watchers.json'), '{ not json', 'utf8')
    await pollOnce({}, id)
    assert.equal(POLL_INFLIGHT.has(id), false)
  } finally {
    if (oldState === undefined) delete process.env.DSH_GITHUB_STATE
    else process.env.DSH_GITHUB_STATE = oldState
    rmSync(dir, { recursive: true, force: true })
  }
})
