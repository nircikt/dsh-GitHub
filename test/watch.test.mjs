/**
 * dsh-GitHub unit tests — pure logic only (no host, no network).
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import * as W from '../lib/watch.js'
import * as S from '../lib/state.js'
import { releaseChecklist, renderReleaseChecklist, normalizeVersion } from '../lib/release.js'
import { redact, shortText } from '../lib/redact.js'

/* ------------------------------------------------------------------ filters */

test('filterReason skips closed items when configured', () => {
  const f = W.normalizeFilters({})
  assert.equal(W.filterReason({ number: 1, state: 'closed' }, f), '已关闭')
  assert.equal(W.filterReason({ number: 1, state: 'open' }, f), null)
})

test('filterReason skips drafts only when skipDrafts is on', () => {
  const on = W.normalizeFilters({ skipDrafts: true })
  const off = W.normalizeFilters({ skipDrafts: false })
  assert.equal(W.filterReason({ number: 1, state: 'open', draft: true }, on), '草稿')
  assert.equal(W.filterReason({ number: 1, state: 'open', draft: true }, off), null)
})

test('filterReason skips bots but lets trusted bots through', () => {
  const f = W.normalizeFilters({ trustedBots: ['dependabot[bot]'] })
  assert.equal(W.filterReason({ number: 1, state: 'open', user: { login: 'renovate[bot]' } }, f), '机器人')
  assert.equal(W.filterReason({ number: 1, state: 'open', user: { login: 'dependabot[bot]' } }, f), null)
  assert.equal(W.filterReason({ number: 1, state: 'open', user: { login: 'some-human' } }, f), null)
})

test('filterReason requires one of the requested labels', () => {
  const f = W.normalizeFilters({ labels: ['ai-fix'] })
  assert.equal(W.filterReason({ number: 1, state: 'open', labels: [{ name: 'bug' }] }, f), '未命中标签')
  assert.equal(W.filterReason({ number: 1, state: 'open', labels: [{ name: 'AI-Fix' }] }, f), null)
})

test('filterReason rejects items carrying an ignored label', () => {
  const f = W.normalizeFilters({ ignoreLabels: ['wontfix'] })
  assert.equal(W.filterReason({ number: 1, state: 'open', labels: [{ name: 'wontfix' }] }, f), '命中忽略标签')
  assert.equal(W.filterReason({ number: 1, state: 'open', labels: [{ name: 'bug' }] }, f), null)
})

test('normalizeFilters fills complete defaults', () => {
  const f = W.normalizeFilters()
  assert.deepEqual(f.labels, [])
  assert.equal(f.skipClosed, true)
  assert.equal(f.skipBots, true)
  assert.equal(f.onlyNewComments, false)
  assert.deepEqual(f.trustedBots, [...W.TRUSTED_BOT_DEFAULTS])
})

/* ------------------------------------------------------------------ hours */

test('parseActiveHours handles multi-range and overnight windows', () => {
  const ranges = W.parseActiveHours('09:00-12:00; 22:00-02:00')
  assert.equal(ranges.length, 2)
  assert.deepEqual(ranges[0], { start: 540, end: 720 })
  assert.deepEqual(ranges[1], { start: 1320, end: 120 })
})

test('parseActiveHours rejects malformed input', () => {
  assert.equal(W.parseActiveHours(''), null)
  assert.equal(W.parseActiveHours('nonsense'), null)
})

test('inActiveHours honours plain and overnight windows', () => {
  const ranges = W.parseActiveHours('09:00-12:00,22:00-02:00')
  const at = (hours, minutes) => new Date(2026, 0, 1, hours, minutes, 0)
  assert.equal(W.inActiveHours(ranges, at(10, 0)), true)
  assert.equal(W.inActiveHours(ranges, at(13, 0)), false)
  assert.equal(W.inActiveHours(ranges, at(23, 30)), true)
  assert.equal(W.inActiveHours(ranges, at(1, 30)), true)
  assert.equal(W.inActiveHours(ranges, at(3, 0)), false)
  assert.equal(W.inActiveHours(null, at(3, 0)), true)
})

/* ------------------------------------------------------------------ wake */

const baseWatcher = (overrides = {}) => ({
  enabled: true,
  observe: false,
  batchLimit: 5,
  maxWakesPerHour: 6,
  cooldownMs: 180_000,
  activeHoursRanges: null,
  lastWakeByNumber: {},
  ...overrides,
})

test('decideWake refuses when disabled, empty, busy, out of hours or capped', () => {
  const fresh = [{ number: 1 }]
  assert.equal(W.decideWake({ watcher: baseWatcher({ enabled: false }), fresh }).reason, '已暂停')
  assert.equal(W.decideWake({ watcher: baseWatcher(), fresh: [] }).reason, '没有新动态')
  assert.equal(W.decideWake({ watcher: baseWatcher(), fresh, sessionIdle: false }).reason.includes('正忙'), true)
  const outOfHours = baseWatcher({ activeHoursRanges: W.parseActiveHours('00:00-00:01') })
  assert.equal(W.decideWake({ watcher: outOfHours, fresh, now: new Date(2026, 0, 1, 12, 0) }).reason, '时段外')
  assert.equal(W.decideWake({ watcher: baseWatcher({ maxWakesPerHour: 1 }), fresh, watcherWakesThisHour: 1 }).reason, '单守每小时上限')
  assert.equal(W.decideWake({ watcher: baseWatcher(), fresh, sessionWakesThisHour: 12 }).reason, '会话每小时上限')
})

test('decideWake returns a batch and lets observe through', () => {
  const fresh = [{ number: 1 }, { number: 2 }, { number: 3 }]
  const auto = W.decideWake({ watcher: baseWatcher({ batchLimit: 2 }), fresh })
  assert.equal(auto.ok, true)
  assert.deepEqual(auto.batch.map((item) => item.number), [1, 2])
  const observe = W.decideWake({ watcher: baseWatcher({ observe: true }), fresh })
  assert.equal(observe.ok, true)
  assert.equal(observe.observe, true)
})

test('decideWake drops items still inside the cooldown window', () => {
  const watcher = baseWatcher({ lastWakeByNumber: { 1: Date.now() } })
  const decision = W.decideWake({ watcher, fresh: [{ number: 1 }, { number: 2 }] })
  assert.equal(decision.ok, true)
  assert.deepEqual(decision.batch.map((item) => item.number), [2])
  const allCooling = W.decideWake({ watcher, fresh: [{ number: 1 }] })
  assert.equal(allCooling.ok, false)
  assert.equal(allCooling.reason, '冷却期')
})

/* ------------------------------------------------------------------ cursors */

test('isNewerCursor compares ISO timestamps and tolerates missing values', () => {
  assert.equal(W.isNewerCursor('2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z'), true)
  assert.equal(W.isNewerCursor('2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'), false)
  assert.equal(W.isNewerCursor('2026-01-01T00:00:00Z', undefined), true)
  assert.equal(W.isNewerCursor('', '2026-01-01T00:00:00Z'), false)
})

test('issueCursor reads both updated_at spellings', () => {
  assert.equal(W.issueCursor({ updated_at: 'x' }), 'x')
  assert.equal(W.issueCursor({ updatedAt: 'y' }), 'y')
  assert.equal(W.issueCursor({}), '')
})

test('prCursor round-trips and picks new comments/reviews ignoring self', () => {
  const cursor = W.prCursor({ commentId: 10, reviewId: 2, headSha: 'abc' })
  assert.deepEqual(W.parsePrCursor(cursor), { commentId: 10, reviewId: 2, headSha: 'abc' })
  assert.deepEqual(W.parsePrCursor('garbage'), { commentId: 0, reviewId: 0, headSha: '' })

  const comments = [
    { id: 12, user: { login: 'reviewer' } },
    { id: 11, user: { login: 'me' } },
    { id: 9, user: { login: 'reviewer' } },
  ]
  assert.deepEqual(W.pickNewComments(comments, cursor, 'me').map((row) => row.id), [12])
  assert.deepEqual(W.pickNewComments(comments, W.prCursor({ commentId: 0, reviewId: 0, headSha: '' }), 'me').map((row) => row.id), [9, 12])

  const reviews = [
    { id: 4, user: { login: 'reviewer' }, state: 'APPROVED' },
    { id: 3, user: { login: 'me' }, state: 'COMMENTED' },
  ]
  assert.deepEqual(W.pickNewReviews(reviews, cursor, 'me').map((row) => row.id), [4])
  assert.equal(W.foreignCommit({ author: { login: 'reviewer' } }, 'me'), true)
  assert.equal(W.foreignCommit({ author: { login: 'me' } }, 'me'), false)
})

/* ------------------------------------------------------------------ render */

test('renderWakeText carries repo, items, goal and the long-task hint', () => {
  const text = W.renderWakeText({
    repo: 'o/r',
    goal: '处理这个仓库的 issue',
    items: [
      { number: 12, title: '崩溃', labels: [{ name: 'bug' }], html_url: 'https://x/12' },
    ],
  })
  assert.match(text, /o\/r/)
  assert.match(text, /#12 崩溃/)
  assert.match(text, /标签: bug/)
  assert.match(text, /处理这个仓库的 issue/)
  assert.match(text, /schtasks/)
  assert.match(text, /github_watch_ack/)
})

test('renderPrWakeText lists comments, reviews and a foreign commit', () => {
  const text = W.renderPrWakeText({
    repo: 'o/r',
    number: 88,
    title: 'feat',
    comments: [{ user: { login: 'reviewer' }, body: 'please fix' }],
    reviews: [{ user: { login: 'lead' }, state: 'CHANGES_REQUESTED', body: 'nope' }],
    newCommit: true,
  })
  assert.match(text, /o\/r#88/)
  assert.match(text, /please fix/)
  assert.match(text, /CHANGES_REQUESTED/)
  assert.match(text, /commit/)
})

test('formatStatus reports every watcher with state', () => {
  const now = Date.now()
  const text = W.formatStatus({
    a: { repo: 'o/one', enabled: true, lastWake: new Date(now - 60_000).toISOString() },
    b: { repo: 'o/two', enabled: false },
  }, now)
  assert.match(text, /o\/one/)
  assert.match(text, /1 分钟前/)
  assert.match(text, /已暂停/)
})

/* ------------------------------------------------------------------ state */

test('state round-trips through an isolated temp directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-github-test-'))
  const old = process.env.DSH_GITHUB_STATE
  process.env.DSH_GITHUB_STATE = dir
  try {
    const state = S.emptyState()
    state.watchers['x'] = { repo: 'o/r', enabled: true, watermarks: { 1: { cursor: 't1' } } }
    assert.equal(S.writeState(state), true)
    assert.equal(S.writeState(state), true) // a second write leaves the .bak copy
    const back = S.readState()
    assert.equal(back.watchers.x.repo, 'o/r')
    assert.equal(back.watchers.x.watermarks['1'].cursor, 't1')
    assert.equal(S.stateWritable(), true)
    assert.ok(S.stateMtime())
    // Corrupt the main file; the .bak copy must keep the watcher.
    writeFileSync(S.stateFile(), '{broken', 'utf8')
    const rescued = S.readState()
    assert.equal(rescued.watchers.x.repo, 'o/r')
  } finally {
    if (old === undefined) delete process.env.DSH_GITHUB_STATE
    else process.env.DSH_GITHUB_STATE = old
    rmSync(dir, { recursive: true, force: true })
  }
})

test('mergeWatermarks keeps the newer cursor and the newer handledAt', () => {
  const merged = S.mergeWatermarks(
    { 1: { cursor: '2026-01-01T00:00:00Z', handledAt: '2026-01-02T00:00:00Z' } },
    { 1: { cursor: '2026-01-03T00:00:00Z', handledAt: '2026-01-01T00:00:00Z' }, 2: { cursor: 'x' } },
  )
  assert.equal(merged['1'].cursor, '2026-01-03T00:00:00Z')
  assert.equal(merged['1'].handledAt, '2026-01-02T00:00:00Z')
  assert.equal(merged['2'].cursor, 'x')
})

test('mergePollResult always keeps stored configuration', () => {
  const stored = { repo: 'o/r', enabled: false, filters: { skipBots: false }, watermarks: { 1: { cursor: 't1' } } }
  const fresh = { repo: 'o/r', enabled: true, filters: { skipBots: true }, intervalSec: 300, watermarks: { 1: { cursor: 't99' } } }
  const merged = S.mergePollResult(stored, fresh)
  assert.equal(merged.enabled, false)
  assert.equal(merged.filters.skipBots, false)
  assert.equal(merged.watermarks['1'].cursor, 't99')
})

test('session wake accounting prunes to the last hour', () => {
  const now = Date.now()
  const wakes = S.recordSessionWake({ s: [now - 3_600_001] }, 's', now)
  assert.equal(S.sessionWakesThisHour(wakes, 's', now), 1)
  const many = S.recordSessionWake({ s: [now, now - 1000] }, 's', now)
  assert.equal(S.sessionWakesThisHour(many, 's', now), 3)
})

/* ------------------------------------------------------------------ redact */

test('redact removes tokens, headers and passwords', () => {
  const dirty = `ghp_${'A'.repeat(36)} Authorization: Bearer abc.def password=hunter2`
  const clean = redact(dirty)
  assert.doesNotMatch(clean, /ghp_[A-Za-z0-9]{20,}/)
  assert.doesNotMatch(clean, /Bearer abc/)
  assert.match(clean, /REDACTED/)
  assert.equal(shortText('a  b\nc'), 'a b c')
})

/* ------------------------------------------------------------------ release */

test('normalizeVersion strips a single leading v', () => {
  assert.equal(normalizeVersion('v1.2.3'), '1.2.3')
  assert.equal(normalizeVersion('1.2.3'), '1.2.3')
})

test('releaseChecklist flags missing or mismatched release parts', () => {
  const aligned = releaseChecklist({
    repo: 'o/r', branch: 'main', headSha: 'abc',
    latestTag: 'v1.2.3', releaseTag: 'v1.2.3', npmVersion: '1.2.3', packageName: 'pkg',
  })
  assert.equal(aligned.aligned, true)
  assert.deepEqual(aligned.missing, [])

  const mismatched = releaseChecklist({
    repo: 'o/r', latestTag: 'v1.2.3', releaseTag: 'v1.2.2', npmVersion: '1.2.2', packageName: 'pkg',
  })
  assert.equal(mismatched.aligned, false)
  assert.deepEqual(mismatched.missing.sort(), ['npm', 'release'])

  const noTag = releaseChecklist({ repo: 'o/r', latestTag: null, releaseTag: null })
  assert.equal(noTag.aligned, false)
  assert.match(renderReleaseChecklist(noTag), /还没有 tag/)
})

/* ------------------------------------------------------------------ utils */

test('splitBatch, pushFiltered and pushHistory keep bounded windows', () => {
  assert.deepEqual(W.splitBatch([1, 2, 3], 2), [1, 2])
  let log = []
  for (let i = 0; i < 10; i += 1) log = W.pushFiltered(log, { number: i, reason: 'r' }, 5)
  assert.equal(log.length, 5)
  assert.equal(log[log.length - 1].number, 9)
  let history = []
  for (let i = 0; i < 30; i += 1) history = W.pushHistory(history, { at: i }, 20)
  assert.equal(history.length, 20)
})

test('ageText renders human ages', () => {
  const now = Date.now()
  assert.equal(W.ageText(new Date(now - 10_000).toISOString(), now), '10 秒前')
  assert.equal(W.ageText(new Date(now - 120_000).toISOString(), now), '2 分钟前')
  assert.equal(W.ageText(new Date(now - 7_200_000).toISOString(), now), '2 小时前')
  assert.equal(W.ageText(false, now), '从未')
})

/* ---------------------------------------------------------- auto-session */

test('renderAutoTasks builds one-shot new-conversation tasks carrying bug + goal chain', () => {
  const tasks = W.renderAutoTasks({
    repo: 'nircikt/magpie-musicbuddy',
    items: [
      { number: 3, title: 'X-Account-Id 缺失导致 401', body: 'AG-UI 与积分接口报错', html_url: 'https://github.com/nircikt/magpie-musicbuddy/issues/3' },
    ],
    goal: '修掉这个 bug',
  })
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].target, 'new')
  assert.equal(tasks[0].number, 3)
  assert.match(tasks[0].title, /magpie-musicbuddy #3/)
  assert.match(tasks[0].prompt, /magpie-musicbuddy#3/)
  assert.match(tasks[0].prompt, /X-Account-Id/)
  assert.match(tasks[0].prompt, /修掉这个 bug/)
  assert.match(tasks[0].prompt, /判断 bug/)
  assert.match(tasks[0].prompt, /跑单测\+E2E/)
  assert.match(tasks[0].prompt, /github_watch_ack/)
  assert.match(tasks[0].rrule, /^DTSTART;TZID=Asia\/Shanghai:/)
  assert.match(tasks[0].rrule, /RRULE:FREQ=DAILY;COUNT=1$/)
})

test('renderAutoTasks uses custom goalChain verbatim', () => {
  const tasks = W.renderAutoTasks({
    repo: 'o/r',
    items: [{ number: 9, title: 't' }],
    goalChain: '只修 bug 别推送',
  })
  assert.match(tasks[0].prompt, /只修 bug 别推送/)
  assert.doesNotMatch(tasks[0].prompt, /跑单测/)
})

test('renderAutoTasks staggers DTSTART by index to avoid same-minute collisions', () => {
  const tasks = W.renderAutoTasks({
    repo: 'o/r',
    items: [{ number: 1, title: 'a' }, { number: 2, title: 'b' }],
  })
  assert.notEqual(tasks[0].rrule, tasks[1].rrule)
})

test('renderAutoTasks DTSTART is a strictly-future Asia/Shanghai occurrence (regression: UTC mislabeled as Shanghai → not_future)', () => {
  const before = Date.now()
  const tasks = W.renderAutoTasks({
    repo: 'o/r',
    items: [{ number: 1, title: 'a' }, { number: 2, title: 'b' }],
  })
  for (const t of tasks) {
    const m = /^DTSTART;TZID=Asia\/Shanghai:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(t.rrule.split('\n')[0])
    assert.ok(m, 'DTSTART must carry a full Shanghai wall-clock stamp')
    const [, Y, Mo, D, H, Mi, S] = m
    // Shanghai wall-clock → UTC instant = wall − 8h. The host rejects not_future.
    const instant = Date.UTC(+Y, +Mo - 1, +D, +H, +Mi, +S) - 8 * 3_600_000
    assert.ok(instant > before, `occurrence ${instant} must be strictly after now ${before}`)
  }
})

test('renderToastText names the plugin and the bug', () => {
  const text = W.renderToastText({
    repo: 'nircikt/magpie-musicbuddy',
    items: [{ number: 3, title: 'X-Account-Id 缺失导致 401' }],
  })
  assert.match(text, /magpie-musicbuddy #3/)
  assert.match(text, /X-Account-Id/)
  assert.equal(W.renderToastText({ repo: 'o/r', items: [] }), '')
})

test('renderAutoTasks builds PR tasks carrying review/comment/commit and pull link', () => {
  const tasks = W.renderAutoTasks({
    repo: 'nircikt/magpie-musicbuddy',
    items: [{
      kind: 'pr', number: 7, title: 'fix points multiplier',
      html_url: 'https://github.com/nircikt/magpie-musicbuddy/pull/7',
      comments: [{ user: { login: 'reviewer' }, body: '倍率要按图片算' }],
      reviews: [{ state: 'CHANGES_REQUESTED', user: { login: 'boss' }, body: '补单测' }],
      newCommit: true,
    }],
    goal: '按 review 改 PR',
  })
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].target, 'new')
  assert.match(tasks[0].title, /处理 PR magpie-musicbuddy #7/)
  assert.match(tasks[0].prompt, /GitHub PR 自动处理/)
  assert.match(tasks[0].prompt, /\/pull\/7/)
  assert.match(tasks[0].prompt, /倍率要按图片算/)
  assert.match(tasks[0].prompt, /CHANGES_REQUESTED.*补单测/)
  assert.match(tasks[0].prompt, /分支有新 commit/)
  assert.match(tasks[0].prompt, /判断 PR/)
  assert.match(tasks[0].prompt, /回复 PR 结论/)
  assert.match(tasks[0].prompt, /github_watch_ack/)
})

test('renderToastText names PR with PR label, not issue', () => {
  const text = W.renderToastText({
    repo: 'nircikt/magpie-musicbuddy',
    items: [{ kind: 'pr', number: 7, title: 'fix points multiplier' }],
  })
  assert.match(text, /GitHub PR · magpie-musicbuddy #7/)
  assert.match(text, /fix points multiplier/)
  assert.doesNotMatch(text, /issue/)
})
