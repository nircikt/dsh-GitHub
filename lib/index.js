/**
 * dsh-GitHub — session-level GitHub superagent for DeepSeek Harness.
 *
 * What it does: poll one or more GitHub repositories, decide whether anything
 * actually needs the session's attention, and — only when the session is idle —
 * inject a wake-up turn carrying the repository, the items, the operator's goal
 * and the completion rule. `github_watch_ack` closes the loop with an ack label
 * so the same item never wakes the session twice.
 *
 * Design constraints:
 *   - never inject while the agent is running (queued input would land in the
 *     client's pending-input area and can be re-sent as a draft);
 *   - per-item watermarks, and our own ack comments never count as news;
 *   - an ack written to disk while a poll is in flight must not be overwritten
 *     by that poll's stale snapshot;
 *   - credentials live in `gh`; every string that leaves the plugin is redacted.
 */

import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import Schema from '@deepseek-ai/schemastery'

import { redact, shortText } from './redact.js'
import { releaseChecklist, renderReleaseChecklist } from './release.js'
import * as gh from './gh.js'
import * as S from './state.js'
import * as W from './watch.js'

export const name = 'dsh-github'
export const inject = ['tools', 'agents', 'webServer', 'schedule', 'workspaceController']
export const SERVER_VERSION = '0.1.5'

/**
 * Build a PowerShell string literal that is data even when the upstream text
 * contains quotes, `$()`, backticks or other PowerShell metacharacters.
 * Single-quoted PS strings only close on `'`; doubling it is the PS escape.
 * Control characters are stripped rather than embedded in a -Command line.
 */
export function psStringLiteral(value) {
  const clean = String(value ?? '').replace(/[\r\n\t\u0000-\u001f\u007f]/g, ' ').slice(0, 240)
  return `'${clean.replace(/'/g, "''")}'`
}

/** Plugin configuration (schemastery: defaults are filled by the host loader). */
export const Config = Schema.object({
  brandName: Schema.string().default('dsh-GitHub')
    .description('唤醒抬头与状态文本里的品牌名'),
  defaultAckLabel: Schema.string().default('dsh-github:done')
    .description('github_watch_ack 未显式指定 label 时打的标签'),
  defaultIntervalSec: Schema.number().default(300)
    .description('新守的默认轮询间隔（秒，30–3600）'),
})

const ROUTE_BASE = '/dsh-github'
const ROUTES_KEY = Symbol.for('dsh-github.activeRoutes')
const TIMERS_KEY = Symbol.for('dsh-github.timers')
const SHARED = (globalThis[ROUTES_KEY] ||= { routes: [] })
const SHARED_TIMERS = (globalThis[TIMERS_KEY] ||= new Map())
/** Watchers with a poll running right now (per-process in-flight guard). */
const POLL_INFLIGHT = new Set()

const MAX_WATCHERS_PER_SESSION = 20
const MAX_WATCHERS_TOTAL = 200

/** Build a tool definition without depending on the host's tool package. */
function defineTool(options) {
  const properties = {}
  const required = []
  for (const [key, spec] of Object.entries(options.parameters || {})) {
    properties[key] = {}
    if (spec.type) properties[key].type = spec.type
    if (spec.items) properties[key].items = spec.items
    if (spec.enum) properties[key].enum = spec.enum
    if (spec.description) properties[key].description = spec.description
    if (spec.required) required.push(key)
  }
  return {
    name: options.name,
    description: options.description,
    parameters: { type: 'object', properties, ...(required.length ? { required } : {}) },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
    },
    async execute(args, exec) {
      const record = args && typeof args === 'object' ? args : {}
      for (const key of required) {
        if (record[key] === undefined || record[key] === null || record[key] === '') {
          return `[error: 缺少必填参数 "${key}"]`
        }
      }
      return redact(await options.execute(record, exec))
    },
  }
}

/** Validate `owner/name`. */
function isValidRepo(repo) {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo || ''))
}

/** Session id of the calling agent, or a clear error. */
function callingSessionId(ctx, exec) {
  const id = exec?.agent?.id
    || (typeof ctx.agents?.currentInitiator === 'function' ? ctx.agents.currentInitiator()?.id : undefined)
  return id ? String(id) : ''
}

/** Stable watcher id for one session + repo (+ kind). */
function watcherId(kind, repo, sessionId) {
  return `${kind}:${repo}#${sessionId}`
}

/**
 * Find the watcher that an ack session belongs to.
 *
 * autoSession tasks start in brand-new conversations, so the calling session
 * id is not the original watcher id. Those sessions are pinned by
 * `pinDelivered`; their repo is recoverable from the scheduled task title
 * (`修 <repo> #<number>` / `处理 PR <repo> #<number>`). Pinned session ids are
 * kept on the watcher so ack can resolve without asking for a sessionId arg.
 */
function watcherMatchesSession(repo, sessionId, watcher) {
  if (!watcher || watcher.enabled === false) return false
  if (watcher.repo !== repo) return false
  if (watcher.sessionId === sessionId) return true
  return (watcher.pinnedSessions || []).includes(sessionId)
}

/** Deterministic 0..max-1 jitter so timers of one watcher do not align. */
function jitter(id, max) {
  let hash = 0
  for (const ch of String(id)) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  return hash % Math.max(1, max)
}

/** Build one watcher record from validated arguments. */
function makeWatcher({ kind, repo, sessionId, args, config, cwd }) {
  const interval = Math.min(3600, Math.max(30, Number(args.intervalSec) || Number(config.defaultIntervalSec) || 300))
  return {
    id: watcherId(kind, repo, sessionId),
    kind,
    repo,
    sessionId,
    cwd: String(cwd || ''),
    goal: String(args.goal || ''),
    goalChain: String(args.goalChain || ''),
    intervalSec: interval,
    enabled: true,
    autoSession: args.autoSession !== false,
    notify: args.notify !== false,
    observe: args.observe === true,
    isolated: args.isolated === true,
    workdir: String(args.workdir || ''),
    numbers: Array.isArray(args.numbers) ? args.numbers.map(Number).filter(Number.isFinite) : [],
    filters: W.normalizeFilters({
      labels: args.labels,
      ignoreLabels: args.ignoreLabels,
      trustedBots: args.trustedBots,
      onlyNewComments: args.onlyNewComments,
      skipClosed: args.skipClosed,
      skipBots: args.skipBots,
      skipDrafts: args.skipDrafts,
    }),
    activeHours: args.activeHours ? String(args.activeHours) : null,
    activeHoursRanges: W.parseActiveHours(args.activeHours),
    maxWakesPerHour: Math.min(24, Math.max(1, Number(args.maxWakesPerHour) || W.DEFAULTS.maxWakesPerHour)),
    batchLimit: Math.min(20, Math.max(1, Number(args.batchLimit) || W.DEFAULTS.batchLimit)),
    cooldownMs: W.DEFAULTS.cooldownMs,
    watermarks: {},
    lastWakeByNumber: {},
    wakeTimes: [],
    history: [],
    filteredLog: [],
    lastPoll: null,
    lastWake: null,
    lastError: null,
    lastDeferred: null,
    nextAt: null,
    consecutiveFailures: 0,
  }
}

/** Merge new configuration onto an existing watcher, keeping all watermarks. */
function updateWatcher(existing, fresh) {
  const next = { ...existing }
  for (const key of ['goal', 'goalChain', 'intervalSec', 'autoSession', 'notify', 'observe', 'isolated', 'workdir', 'cwd', 'numbers', 'filters',
    'activeHours', 'activeHoursRanges', 'maxWakesPerHour', 'batchLimit', 'cooldownMs']) {
    if (fresh[key] !== undefined) next[key] = fresh[key]
  }
  next.enabled = true
  return next
}

/** Read + write one watcher back into the shared state. */
function persist(record) {
  try {
    const state = S.readState()
    const stored = state.watchers[record.id]
    if (!stored) return false
    state.watchers[record.id] = S.mergePollResult(stored, record)
    return S.writeState(state)
  } catch {
    return false
  }
}

/** Inject one wake-up message into a live, idle session. */
function wakeSession(ctx, sessionId, text, facts = {}) {
  let agent
  try {
    agent = ctx.agents?.get?.(sessionId)
  } catch {
    agent = undefined
  }
  if (!agent) return { ok: false, reason: '会话已经不在宿主里了（宿主重启过或会话被关闭）' }
  if (agent.status !== 'idle') return { ok: false, busy: true, reason: '会话正忙（等它空闲，这轮自动顺延）' }
  const message = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: redact(text) }],
    source: { kind: 'dsh-github-wake', ...facts },
  }
  try {
    if (typeof agent.followup === 'function') {
      agent.followup(message)
      return { ok: true, via: 'followup' }
    }
    if (typeof agent.steer === 'function') {
      agent.steer(message)
      return { ok: true, via: 'steer' }
    }
    return { ok: false, reason: '宿主没有提供 followup / steer，无法投递' }
  } catch (error) {
    return { ok: false, reason: `投递抛错：${shortText(error?.message || error)}` }
  }
}

/** Best-effort Windows toast via PowerShell (never throws into the poll loop). */
function fireToast(title, message) {
  try {
    const safeTitle = String(title).replace(/[\r\n]/g, ' ').slice(0, 120)
    const safeMsg = String(message).replace(/[\r\n]+/g, ' ').slice(0, 240)
    // PowerShell + WinRT toast, no third-party module required.
    const ps = [
      '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
      '$t = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
      '$x = $t.GetElementsByTagName("text")',
      `$x.Item(0).InnerText = ${psStringLiteral(safeTitle)}`,
      `$x.Item(1).InnerText = ${psStringLiteral(safeMsg)}`,
      '$toast = [Windows.UI.Notifications.ToastNotification]::new($t)',
      '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("dsh-GitHub").Show($toast)',
    ].join('; ')
    gh.runCommand('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeoutMs: 15_000 })
      .catch(() => {})
    return true
  } catch {
    return false
  }
}

/**
 * Auto-session dispatch: create a one-shot `new` conversation task for each
 * fresh item and let the Host run it autonomously. No live/idle source session
 * is required — this is the whole point of the mode. Schedule owns activation,
 * so the task survives source-session closure and host restarts.
 */
async function dispatchAutoSession(ctx, disk, batch) {
  const schedule = ctx?.schedule
  if (!schedule || typeof schedule.create !== 'function') {
    return { ok: false, reason: '宿主未提供 ctx.schedule，无法自动开新对话' }
  }
  const tasks = W.renderAutoTasks({
    repo: disk.repo,
    items: batch,
    goal: disk.goal,
    goalChain: disk.goalChain,
  })
  const created = []
  const cwd = String(disk.workdir || disk.cwd || '')
  const target = { kind: 'new_once', create: cwd ? { cwd } : {} }
  for (const task of tasks) {
    try {
      const entry = await schedule.create({
        title: task.title,
        prompt: task.prompt,
        timing: { kind: 'rrule', rrule: task.rrule },
        target,
      })
      const id = entry?.id ?? entry?.task?.id ?? ''
      const sessionId = entry?.target?.sessionId ?? ''
      // The reserved id becomes a known Session only after delivery. The
      // delivery observer in apply() then pins it after persistence succeeds.
      created.push({ number: task.number, id, sessionId })
    } catch (error) {
      return { ok: false, reason: `创建自动任务失败：${shortText(error?.message || error)}` }
    }
  }
  return { ok: true, via: 'schedule', created }
}

/** Failure backoff: 30s → 60 → 120 … capped at 15 minutes. */
function backoffMs(failures) {
  return Math.min(15 * 60_000, 30_000 * 2 ** Math.max(0, failures - 1))
}

/** Poll one issue watcher. */
async function pollIssues(ctx, watcher) {
  const state = S.readState()
  const disk = state.watchers[watcher.id]
  if (!disk || disk.enabled === false) return
  const now = new Date()
  if (disk.nextAt && Date.parse(disk.nextAt) > now.getTime()) return

  const repoResult = await gh.listIssues(disk.repo)
  if (!repoResult.ok) {
    disk.consecutiveFailures = (disk.consecutiveFailures || 0) + 1
    disk.lastError = shortText(repoResult.error)
    disk.lastErrorAt = now.toISOString()
    disk.nextAt = new Date(now.getTime() + backoffMs(disk.consecutiveFailures)).toISOString()
    persist(disk)
    return
  }
  disk.consecutiveFailures = 0
  disk.nextAt = null
  disk.lastPoll = now.toISOString()

  const me = disk.selfLogin || (await gh.getLogin())
  if (me && !disk.selfLogin) disk.selfLogin = me
  const filterLog = []
  const fresh = []

  for (const item of repoResult.value) {
    if (item.pull_request) continue // the PR watcher owns pull requests
    const reason = W.filterReason(item, disk.filters)
    if (reason) {
      filterLog.push({ number: item.number, title: item.title, reason })
      continue
    }
    const cursor = W.issueCursor(item)
    const previous = disk.watermarks[String(item.number)]
    if (!W.isNewerCursor(cursor, previous?.cursor)) continue

    if (disk.filters.onlyNewComments) {
      const comments = await gh.listIssueComments(disk.repo, item.number, 3)
      if (!comments.ok) {
        // A failed comment read is NOT "no new comments": retry next round.
        disk.lastError = shortText(comments.error)
        continue
      }
      const latest = comments.value[0]
      const login = W.loginOf(latest)
      const commentCursor = String(latest?.created_at ?? '')
      if (me && login.toLowerCase() === me.toLowerCase()) {
        // Self-echo: our own comment is not news; advance silently.
        disk.watermarks[String(item.number)] = {
          ...(previous || {}), cursor, commentCursor, selfEchoAt: now.toISOString(),
        }
        continue
      }
      if (!W.isNewerCursor(commentCursor, previous?.commentCursor)) continue
      fresh.push({ ...item, cursor, commentCursor, latestComment: latest })
    } else {
      fresh.push({ ...item, cursor })
    }
  }

  const sessionWakes = S.sessionWakesThisHour(state.sessionWakes, disk.sessionId, now.getTime())
  const watcherWakes = (Array.isArray(disk.wakeTimes) ? disk.wakeTimes : [])
    .filter((at) => now.getTime() - Number(at) < 3_600_000)
  // 缺省视为开启：旧 watcher 状态文件没有 autoSession 字段，重启后自动迁移到新模式。
  const autoSession = disk.autoSession !== false
  // auto-session 模式不依赖源会话存活/idle，也不吃「本会话每小时唤醒数」配额。
  const idle = autoSession ? true : isSessionIdle(ctx, disk.sessionId)
  const decision = W.decideWake({
    watcher: disk,
    fresh,
    now,
    sessionIdle: idle,
    watcherWakesThisHour: watcherWakes.length,
    sessionWakesThisHour: autoSession ? 0 : sessionWakes,
  })

  if (!decision.ok) {
    if (decision.observe) {
      disk.lastDeferred = `只观察：本轮本会唤醒 ${fresh.length} 条（${fresh.map((item) => `#${item.number}`).join(', ')}）`
    } else {
      disk.lastDeferred = decision.reason
    }
    for (const row of filterLog.slice(0, 3)) {
      disk.filteredLog = W.pushFiltered(disk.filteredLog, row)
    }
    persist(disk)
    return
  }

  const batch = decision.batch
  if (decision.observe) {
    disk.lastDeferred = `只观察：本轮本会${autoSession ? '开新对话任务' : '唤醒'} ${batch.length} 条`
    disk.history = W.pushHistory(disk.history, { at: now.toISOString(), observe: true, numbers: batch.map((item) => item.number) })
    persist(disk)
    return
  }

  let wake
  if (autoSession) {
    wake = await dispatchAutoSession(ctx, disk, batch)
    if (wake.ok && disk.notify !== false) {
      const toast = W.renderToastText({ repo: disk.repo, items: batch })
      fireToast('dsh-GitHub：已自动开对话修 bug', toast)
    }
  } else {
    const text = W.renderWakeText({
      repo: disk.repo,
      items: batch,
      goal: disk.goal,
      isolated: disk.isolated,
      workdir: disk.workdir,
    })
    wake = wakeSession(ctx, disk.sessionId, text, { cause: 'issue', repo: disk.repo })
  }
  if (!wake.ok) {
    disk.lastDeferred = wake.reason
    disk.lastError = wake.reason
    disk.lastErrorAt = now.toISOString()
    persist(disk)
    return
  }
  for (const item of batch) {
    disk.watermarks[String(item.number)] = {
      ...(disk.watermarks[String(item.number)] || {}),
      cursor: item.cursor,
      commentCursor: item.commentCursor,
      deliveredAt: now.toISOString(),
      round: Number(disk.watermarks[String(item.number)]?.round || 0) + 1,
    }
    disk.lastWakeByNumber = W.markWoken(disk.lastWakeByNumber, item.number, now.getTime())
  }
  disk.lastWake = now.toISOString()
  disk.lastDeferred = null
  disk.lastError = null
  disk.wakeTimes = [...watcherWakes, now.getTime()]
  disk.history = W.pushHistory(disk.history, {
    at: now.toISOString(), ok: true, numbers: batch.map((item) => item.number), via: wake.via,
  })
  for (const row of filterLog.slice(0, 3)) {
    disk.filteredLog = W.pushFiltered(disk.filteredLog, row)
  }
  state.sessionWakes = S.recordSessionWake(state.sessionWakes, disk.sessionId, now.getTime())
  S.writeState(state)
  persist(disk)
}

/** Is a session live and idle? */
function isSessionIdle(ctx, sessionId) {
  try {
    const agent = ctx.agents?.get?.(sessionId)
    return Boolean(agent) && agent.status === 'idle'
  } catch {
    return false
  }
}

/** Poll one PR watcher. */
async function pollPull(ctx, watcher) {
  const state = S.readState()
  const disk = state.watchers[watcher.id]
  if (!disk || disk.enabled === false) return
  const now = new Date()
  if (disk.nextAt && Date.parse(disk.nextAt) > now.getTime()) return

  const me = disk.selfLogin || (await gh.getLogin())
  if (me && !disk.selfLogin) disk.selfLogin = me
  const pullsResult = await gh.listOpenPulls(disk.repo)
  if (!pullsResult.ok) {
    disk.consecutiveFailures = (disk.consecutiveFailures || 0) + 1
    disk.lastError = shortText(pullsResult.error)
    disk.lastErrorAt = now.toISOString()
    disk.nextAt = new Date(now.getTime() + backoffMs(disk.consecutiveFailures)).toISOString()
    persist(disk)
    return
  }
  disk.consecutiveFailures = 0
  disk.nextAt = null
  disk.lastPoll = now.toISOString()

  const fresh = []
  const numbers = Array.isArray(disk.numbers) ? disk.numbers : []
  for (const pr of pullsResult.value) {
    if (numbers.length > 0 && !numbers.includes(Number(pr.number))) continue
    if (numbers.length === 0 && me && String(pr.user?.login || '').toLowerCase() !== me.toLowerCase()) continue

    const key = `pr:${pr.number}`
    const previous = disk.watermarks[key] || { cursor: W.prCursor({ commentId: 0, reviewId: 0, headSha: '' }) }
    const parsed = W.parsePrCursor(previous.cursor)
    const comments = await gh.listPullComments(disk.repo, pr.number, 10)
    if (!comments.ok) { disk.lastError = shortText(comments.error); continue }
    const newComments = W.pickNewComments(comments.value, parsed, me)
    const reviews = await gh.listPullReviews(disk.repo, pr.number, 10)
    if (!reviews.ok) { disk.lastError = shortText(reviews.error); continue }
    const newReviews = W.pickNewReviews(reviews.value, parsed, me)
    const commits = await gh.listPullCommits(disk.repo, pr.number, 1)
    if (!commits.ok) { disk.lastError = shortText(commits.error); continue }
    const headCommit = commits.value[0]
    const headSha = String(headCommit?.sha || '')
    const newCommit = Boolean(headSha) && Boolean(parsed.headSha) && headSha !== parsed.headSha
      && W.foreignCommit(headCommit, me)
    if (newComments.length === 0 && newReviews.length === 0 && !newCommit) continue
    fresh.push({ pr, comments: newComments, reviews: newReviews, headSha, newCommit, cursor: previous.cursor })
  }

  const sessionWakes = S.sessionWakesThisHour(state.sessionWakes, disk.sessionId, now.getTime())
  const watcherWakes = (Array.isArray(disk.wakeTimes) ? disk.wakeTimes : [])
    .filter((at) => now.getTime() - Number(at) < 3_600_000)
  // 缺省视为开启：PR 新回应也走自动开新对话，不依赖源会话空闲。
  const autoSession = disk.autoSession !== false
  const idle = autoSession ? true : isSessionIdle(ctx, disk.sessionId)
  const decision = W.decideWake({
    watcher: { ...disk, cooldownMs: 0 },
    fresh: fresh.map((row) => ({ number: row.pr.number })),
    now,
    sessionIdle: idle,
    watcherWakesThisHour: watcherWakes.length,
    sessionWakesThisHour: autoSession ? 0 : sessionWakes,
  })
  if (!decision.ok) {
    disk.lastDeferred = decision.reason
    persist(disk)
    return
  }
  if (decision.observe) {
    disk.lastDeferred = `只观察：本轮本会${autoSession ? '开新对话任务' : '唤醒'} ${fresh.length} 条 PR（${fresh.map((row) => `#${row.pr.number}`).join(', ')}）`
    disk.history = W.pushHistory(disk.history, { at: now.toISOString(), observe: true, numbers: fresh.map((row) => row.pr.number) })
    persist(disk)
    return
  }
  const picked = fresh.slice(0, Number(disk.batchLimit) || W.DEFAULTS.batchLimit)
  let wake
  if (autoSession) {
    // PR 新回应也走宿主 Schedule 建全新对话：带上评论/review/commit 原文 + 目标链。
    const items = picked.map((row) => ({
      kind: 'pr',
      number: row.pr.number,
      title: row.pr.title,
      html_url: row.pr.html_url || `https://github.com/${disk.repo}/pull/${row.pr.number}`,
      comments: row.comments,
      reviews: row.reviews,
      newCommit: row.newCommit,
    }))
    wake = await dispatchAutoSession(ctx, disk, items)
    if (wake.ok && disk.notify !== false) {
      const toast = W.renderToastText({ repo: disk.repo, items })
      fireToast('dsh-GitHub：已自动开对话处理 PR', toast)
    }
  } else {
    const text = picked.map((row) => W.renderPrWakeText({
      repo: disk.repo,
      number: row.pr.number,
      title: row.pr.title,
      goal: disk.goal,
      comments: row.comments,
      reviews: row.reviews,
      newCommit: row.newCommit,
    })).join('\n\n')
    wake = wakeSession(ctx, disk.sessionId, text, { cause: 'pr', repo: disk.repo })
  }
  if (!wake.ok) {
    disk.lastDeferred = wake.reason
    persist(disk)
    return
  }
  for (const row of picked) {
    const key = `pr:${row.pr.number}`
    const cursor = W.prCursor({
      commentId: row.comments.length > 0 ? Number(row.comments[row.comments.length - 1].id) : Number(W.parsePrCursor(disk.watermarks[key]?.cursor).commentId),
      reviewId: row.reviews.length > 0 ? Number(row.reviews[row.reviews.length - 1].id) : Number(W.parsePrCursor(disk.watermarks[key]?.cursor).reviewId),
      headSha: row.headSha || W.parsePrCursor(disk.watermarks[key]?.cursor).headSha,
    })
    disk.watermarks[key] = { cursor, deliveredAt: now.toISOString() }
    disk.lastWakeByNumber = W.markWoken(disk.lastWakeByNumber, row.pr.number, now.getTime())
  }
  disk.lastWake = now.toISOString()
  disk.lastDeferred = null
  disk.lastError = null
  disk.wakeTimes = [...watcherWakes, now.getTime()]
  disk.history = W.pushHistory(disk.history, { at: now.toISOString(), ok: true, numbers: picked.map((row) => row.pr.number), via: wake.via })
  state.sessionWakes = S.recordSessionWake(state.sessionWakes, disk.sessionId, now.getTime())
  S.writeState(state)
  persist(disk)
}

/** One poll for a watcher id, reading the freshest record from disk first. */
async function pollOnce(ctx, id) {
  // Per-watcher in-flight guard. The startup one-shot timer and the interval
  // timer can fire together, and a slow poll let two overlapping ticks both
  // decide to wake on the same item — two conversations for one bug.
  const key = String(id)
  if (POLL_INFLIGHT.has(key)) return
  POLL_INFLIGHT.add(key)
  try {
    await pollWake(ctx, id)
  } finally {
    POLL_INFLIGHT.delete(key)
  }
}

async function pollWake(ctx, id) {
  const state = S.readState()
  const watcher = state.watchers[id]
  if (!watcher) {
    stopTimer(id)
    return
  }
  if (watcher.kind === 'pr') await pollPull(ctx, watcher)
  else await pollIssues(ctx, watcher)
}

/** Timer bookkeeping. */
function startTimer(ctx, watcher) {
  stopTimer(watcher.id)
  const delay = Math.max(30, Number(watcher.intervalSec) || 300) * 1000
  const first = setTimeout(() => {
    pollOnce(ctx, watcher.id).catch(() => { /* surfaced through state */ })
  }, 3000 + jitter(watcher.id, 5000))
  const timer = setInterval(() => {
    pollOnce(ctx, watcher.id).catch(() => { /* surfaced through state */ })
  }, delay)
  if (typeof first.unref === 'function') first.unref()
  if (typeof timer.unref === 'function') timer.unref()
  SHARED_TIMERS.set(watcher.id, { first, timer, ctx })
}

function stopTimer(id) {
  const entry = SHARED_TIMERS.get(String(id))
  if (!entry) return
  if (entry.first) clearTimeout(entry.first)
  if (entry.timer) clearInterval(entry.timer)
  SHARED_TIMERS.delete(String(id))
}

function stopAllTimers() {
  for (const id of [...SHARED_TIMERS.keys()]) stopTimer(id)
}

/** Restore one timer per stored watcher at plugin start. */
function restoreTimers(ctx) {
  const state = S.readState()
  for (const watcher of Object.values(state.watchers)) {
    if (!watcher || watcher.enabled === false) continue
    startTimer(ctx, watcher)
  }
}

/** Register the HTTP status routes (read-only; one loopback-safe origin check). */
function registerRoutes(ctx) {
  for (const dispose of SHARED.routes.splice(0)) {
    try { dispose() } catch { /* old instance already gone */ }
  }
  const route = {
    kind: 'prefix',
    path: ROUTE_BASE,
    handler(req, res) {
      try {
        const url = new URL(req.url ?? '/', 'http://x')
        if (req.method === 'GET' && url.pathname === `${ROUTE_BASE}/state`) {
          const state = S.readState()
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({
            schemaVersion: 1,
            version: SERVER_VERSION,
            watchers: Object.values(state.watchers).map((watcher) => ({
              id: watcher.id, repo: watcher.repo, kind: watcher.kind, sessionId: watcher.sessionId,
              enabled: watcher.enabled !== false, observe: watcher.observe === true,
              intervalSec: watcher.intervalSec, lastPoll: watcher.lastPoll, lastWake: watcher.lastWake,
              lastError: watcher.lastError, lastDeferred: watcher.lastDeferred,
            })),
          }))
          return
        }
        if (req.method === 'GET' && url.pathname === `${ROUTE_BASE}/diagnose`) {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ schemaVersion: 1, ok: true, version: SERVER_VERSION, stateDir: S.stateDir(), stateWritable: S.stateWritable(), mtime: S.stateMtime() }))
          return
        }
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(redact(String(error?.message || error)))
      }
    },
  }
  try {
    SHARED.routes.push(ctx.webServer.register(route))
  } catch {
    // webServer absent (headless) — the tools still work.
  }
}

/** gh CLI health probe, cached for five minutes. */
let healthCache = { at: 0, value: null }
async function ghHealth() {
  if (healthCache.value && Date.now() - healthCache.at < 300_000) return healthCache.value
  const res = await gh.runGh(['--version'], { timeoutMs: 15_000 })
  const value = res.code === 0
    ? { ok: true, version: String(res.stdout || '').split('\n')[0].slice(0, 80) }
    : { ok: false, error: shortText(res.stderr || res.stdout || 'gh --version failed') }
  healthCache = { at: Date.now(), value }
  return value
}

/** Token scopes via one cached `gh api -i user` call. */
let scopesCache = { at: 0, value: null }
async function tokenScopes() {
  if (scopesCache.value && Date.now() - scopesCache.at < 300_000) return scopesCache.value
  const res = await gh.runGh(['api', '-i', 'user'], { timeoutMs: 20_000 })
  let value = { ok: false, scopes: [], error: null }
  if (res.code !== 0) {
    value.error = shortText(res.stderr || res.stdout)
  } else {
    const line = String(res.stdout || '').split('\n').find((row) => row.toLowerCase().startsWith('x-oauth-scopes:'))
    const raw = line ? line.slice('x-oauth-scopes:'.length).trim() : ''
    value = { ok: true, scopes: raw ? raw.split(',').map((scope) => scope.trim()).filter(Boolean) : [], error: null }
  }
  scopesCache = { at: Date.now(), value }
  return value
}

/** All tools. `ctx` supplies the live agent registry for delivery. */
export function apply(ctx, config = {}) {
  const resolved = {
    brandName: String(config.brandName || 'dsh-GitHub'),
    defaultAckLabel: String(config.defaultAckLabel || 'dsh-github:done'),
    defaultIntervalSec: Number(config.defaultIntervalSec) || 300,
  }

  // Reserved new_once ids are not yet known Sessions. Pin only after the
  // schedule receipt confirms persistence, and retry failures instead of hiding them.
  const pinnedDeliveries = new Set()
  let pinBusy = false
  const pinDelivered = async () => {
    if (pinBusy) return
    pinBusy = true
    try {
      const entries = await ctx.schedule.catalog()
      // Auto-session titles are assigned by the poller: issue = "修 <repo> #N",
      // PR = "处理 PR <repo> #N". Both must be pinned; matching only issues left
      // every automated PR conversation unable to resolve its watcher on ack.
      const deliveries = entries.filter(entry =>
        /^(?:修|处理 PR) .* #\d+/.test(entry.title || '') && entry.lastDelivery)
        .sort((a, b) => String(a.lastDelivery.deliveredAt).localeCompare(String(b.lastDelivery.deliveredAt)))
      for (const entry of deliveries) {
        const sessionId = entry.lastDelivery.targetSessionId
        if (!sessionId || pinnedDeliveries.has(sessionId)) continue
        try {
          await ctx.workspaceController.pinSession({ sessionId })
          pinnedDeliveries.add(sessionId)
          // Persist the pin so github_watch_ack can find this auto-session
          // watcher from the new conversation that actually runs the fix.
          try {
            const pinState = S.readState()
            const pinWatcher = Object.values(pinState.watchers)
              .find((candidate) => watcherMatchesSession(candidate.repo, sessionId, candidate))
            if (pinWatcher) {
              const pins = Array.isArray(pinWatcher.pinnedSessions) ? pinWatcher.pinnedSessions : []
              if (!pins.includes(sessionId)) {
                pinWatcher.pinnedSessions = [...pins, sessionId].slice(-100)
                S.writeState(pinState)
              }
            }
          } catch (error) {
            ctx.logger?.warn?.(`dsh-github: pin record ${sessionId}: ${shortText(error?.message || error)}`)
          }
        } catch (error) {
          if (error?.code === 'session/not-found') pinnedDeliveries.add(sessionId)
          ctx.logger?.warn?.(`dsh-github: pin ${sessionId}: ${shortText(error?.message || error)}`)
        }
      }
    } catch (error) {
      ctx.logger?.warn?.(`dsh-github: pin delivery failed: ${shortText(error?.message || error)}`)
    } finally { pinBusy = false }
  }
  const pinTimer = setInterval(pinDelivered, 3000)
  pinTimer.unref?.()
  // Boot: restore timers and routes once the host services are mounted.
  const boot = setTimeout(() => {
    try { restoreTimers(ctx) } catch { /* state file may be absent */ }
    try { registerRoutes(ctx) } catch { /* webServer may be absent */ }
  }, 800)
  if (typeof boot.unref === 'function') boot.unref()

  ctx.effect(() => () => {
    clearTimeout(boot)
    clearInterval(pinTimer)
    stopAllTimers()
    for (const dispose of SHARED.routes.splice(0)) {
      try { dispose() } catch { /* already gone */ }
    }
  })

  ctx.tools.register(defineTool({
    name: 'github_watch_start',
    description: 'Watch a GitHub repository for issues. By default (autoSession=true) each new issue creates a BRAND-NEW conversation via host schedule that runs the fix autonomously — no live/idle session needed — plus a Windows toast. Set autoSession=false to wake THIS idle session instead. Use github_watch_ack to close an item.',
    parameters: {
      repo: { type: 'string', required: true, description: 'owner/name' },
      goal: { type: 'string', description: 'What to do when woken (shown in the wake-up message).' },
      goalChain: { type: 'string', description: 'Auto-session mode: the full instruction chain put into the new conversation prompt (default: judge bug → fix → unit tests+E2E → push → update magpie → reply issue → ack).' },
      autoSession: { type: 'boolean', description: 'On a new issue, create a NEW conversation that runs the fix autonomously via host schedule (default true). No live/idle session required. Set false to wake this session instead.' },
      notify: { type: 'boolean', description: 'Send a Windows toast naming the bug and plugin when a new conversation is dispatched (default true).' },
      intervalSec: { type: 'number', description: 'Polling interval in seconds (30–3600, default 300).' },
      labels: { type: 'array', items: { type: 'string' }, description: 'Only items carrying one of these labels.' },
      ignoreLabels: { type: 'array', items: { type: 'string' }, description: 'Skip items carrying any of these labels.' },
      trustedBots: { type: 'array', items: { type: 'string' }, description: 'Bots allowed through even when skipBots is on (default: dependabot[bot], renovate[bot]).' },
      onlyNewComments: { type: 'boolean', description: 'Wake only for new comments (pushes/label edits do not wake).' },
      skipBots: { type: 'boolean', description: 'Skip bot authors (default true).' },
      skipClosed: { type: 'boolean', description: 'Skip closed items (default true).' },
      skipDrafts: { type: 'boolean', description: 'Skip draft PRs (default true).' },
      activeHours: { type: 'string', description: 'Wake only inside these windows, e.g. "09:00-12:00,14:00-23:00"; overnight ranges supported.' },
      maxWakesPerHour: { type: 'number', description: 'Per-watcher wake cap (default 6).' },
      batchLimit: { type: 'number', description: 'Max items per wake-up (default 5).' },
      observe: { type: 'boolean', description: 'Observe only: record what would have woken, never inject.' },
      isolated: { type: 'boolean', description: 'Ask the session to work in a one-off git worktree (workdir must be set).' },
      workdir: { type: 'string', description: 'Repository checkout used for isolated worktrees.' },
    },
    async execute(args, exec) {
      const repo = String(args.repo).trim()
      if (!isValidRepo(repo)) return `[error: repo 要写成 owner/name，收到 "${repo}"]`
      const sessionId = callingSessionId(ctx, exec)
      if (!sessionId) return '[error: 拿不到当前会话 id，无法建守]'
      const state = S.readState()
      const watchers = state.watchers || {}
      const own = Object.values(watchers).filter((watcher) => watcher.sessionId === sessionId)
      const id = watcherId('github', repo, sessionId)
      if (!watchers[id] && own.length >= MAX_WATCHERS_PER_SESSION) {
        return `[error: 当前会话已有 ${MAX_WATCHERS_PER_SESSION} 条守，先 github_watch_stop 掉不用的]`
      }
      if (!watchers[id] && Object.keys(watchers).length >= MAX_WATCHERS_TOTAL) {
        return `[error: 全局守数量已达上限 ${MAX_WATCHERS_TOTAL}]`
      }
      const repoCheck = await gh.getRepo(repo)
      if (!repoCheck.ok) return `[error: 读不到仓库 ${repo}：${repoCheck.error}]`
      const cwd = exec?.agent?.session?.header?.cwd || ''
      const fresh = makeWatcher({ kind: 'github', repo, sessionId, args, config: resolved, cwd })
      state.watchers[id] = watchers[id] ? updateWatcher(watchers[id], fresh) : fresh
      if (!S.writeState(state)) return '[error: 状态文件写入失败，检查状态目录权限]'
      startTimer(ctx, state.watchers[id])
      const warned = state.watchers[id].observe ? '（只观察，不会真正叫醒）' : ''
      return `已建立守：${repo}${warned}\n轮询：每 ${state.watchers[id].intervalSec} 秒一次\n目标：${state.watchers[id].goal || '（未设置，唤醒消息里不带目标）'}`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'github_watch_stop',
    description: 'Stop watching a repository for the current session (deletes the watcher and its watermarks).',
    parameters: {
      repo: { type: 'string', required: true, description: 'owner/name' },
    },
    async execute(args, exec) {
      const sessionId = callingSessionId(ctx, exec)
      const repo = String(args.repo).trim()
      const state = S.readState()
      const ids = Object.values(state.watchers)
        .filter((watcher) => watcher.repo === repo && watcher.sessionId === sessionId)
        .map((watcher) => watcher.id)
      if (ids.length === 0) return `[error: 当前会话没有守 ${repo}]`
      for (const id of ids) delete state.watchers[id]
      if (!S.writeState(state)) return '[error: 删除写盘失败，这条守还在]'
      for (const id of ids) stopTimer(id)
      return `已停止守：${repo}（${ids.length} 条）`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'github_watch_status',
    description: 'Show every watcher with its state, last poll, last wake, deferred reason and last error.',
    parameters: {},
    async execute() {
      const state = S.readState()
      const lines = [W.formatStatus(state.watchers)]
      for (const watcher of Object.values(state.watchers)) {
        if (watcher.lastDeferred) lines.push(`  ${watcher.repo}：最近未唤醒原因 —— ${watcher.lastDeferred}`)
      }
      return lines.join('\n')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'github_watch_ack',
    description: 'Close one issue/PR for the current watcher: resolve its watermark, add the ack label (and optionally a comment). Same item will not wake the session again until it changes.',
    parameters: {
      repo: { type: 'string', required: true, description: 'owner/name' },
      number: { type: 'number', required: true, description: 'Issue/PR number' },
      note: { type: 'string', description: 'Short note recorded in history (never post it with tokens).' },
      label: { type: 'string', description: `Ack label (default ${resolved.defaultAckLabel}).` },
      comment: { type: 'string', description: 'Optional comment body to post. Requires confirm: true.' },
      confirm: { type: 'boolean', description: 'Required when posting a comment.' },
    },
    async execute(args, exec) {
      const sessionId = callingSessionId(ctx, exec)
      const repo = String(args.repo).trim()
      const number = Number(args.number)
      if (!isValidRepo(repo) || !Number.isFinite(number)) return '[error: repo 或 number 不合法]'
      const state = S.readState()
      // Resolve the watcher by identity, not by a naive id join: an
      // autoSession task runs the fix in a brand-new conversation whose id is
      // not the watcher's session id, so the old `${kind}:${repo}#${session}`
      // lookup always missed and every ack silently failed.
      const candidates = Object.entries(state.watchers)
        .filter(([, candidate]) => watcherMatchesSession(repo, sessionId, candidate))
      const own = candidates.find(([key]) => key === watcherId('github', repo, sessionId)
        || key === watcherId('pr', repo, sessionId))
      const picked = own || candidates[0]
      if (!picked) return `[error: 当前会话没有守 ${repo}，先 github_watch_start]`
      const [id, watcherRecord] = picked
      const label = String(args.label || resolved.defaultAckLabel)
      const labeled = await gh.addLabel(repo, number, label)
      if (!labeled.ok) return `[error: 打标签失败：${labeled.error}]`
      let commented = false
      if (args.comment) {
        if (args.confirm !== true) return '[error: 写评论必须显式传 confirm: true（标签已打，评论未发）]'
        const body = `${args.comment}\n\n<!-- dsh-github:ack -->`
        const posted = await gh.addComment(repo, number, body)
        if (!posted.ok) return `[error: 评论失败：${posted.error}]`
        commented = true
      }
      // Read the cursor *after* the label/comment writes: `updated_at` moves
      // when we label the item, so a pre-write cursor would still look stale
      // to the next poll and the same item would wake the session again.
      const issue = await gh.getIssue(repo, number)
      if (!issue.ok) return `[error: 标签已打，但复核 #${number} 失败：${issue.error}]`
      const cursor = W.issueCursor(issue.value)
      if (!cursor) return `[error: 标签已打，但读不到 #${number} 的 updated_at，收口未记录]`
      const keys = [String(number)]
      if (watcherRecord.kind === 'pr') keys.push(`pr:${number}`)
      // Re-read before writing: the label/comment round trips took seconds and
      // a poll may have merged newer watermarks in the meantime.
      const latest = S.readState()
      const target = latest.watchers[id]
      if (!target) return `[error: 标签已打，但守记录已被移除，收口未记录]`
      for (const key of keys) {
        target.watermarks[key] = {
          ...(target.watermarks[key] || {}),
          cursor,
          commentCursor: new Date().toISOString(),
          handledAt: new Date().toISOString(),
          note: args.note ? String(args.note).slice(0, 200) : undefined,
        }
      }
      target.history = W.pushHistory(target.history, {
        at: new Date().toISOString(), ack: number, label, commented,
      })
      return S.writeState(latest)
        ? `已收口 #${number}：标签「${label}」${commented ? ' + 评论' : ''}${args.note ? `；备注：${args.note}` : ''}`
        : `[error: 标签已打，但状态写入失败，收口可能重复唤醒 #${number}]`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'github_pr_watch',
    description: 'Watch open pull requests for new review comments, reviews and foreign commits. By default (autoSession=true) a new PR response opens a brand-new host conversation that runs the goal chain autonomously, plus a Windows toast naming the PR. Set autoSession=false to wake THIS session instead. Watches your own PRs by default; pass numbers to pin specific PRs.',
    parameters: {
      repo: { type: 'string', required: true, description: 'owner/name' },
      numbers: { type: 'array', items: { type: 'number' }, description: 'Pin specific PR numbers; empty = all open PRs authored by the logged-in user.' },
      goal: { type: 'string', description: 'What to do when woken.' },
      goalChain: { type: 'string', description: 'The step chain the new conversation runs (default: judge → fix → test+E2E → push → update magpie → reply PR → ack).' },
      autoSession: { type: 'boolean', description: 'Open a new conversation per PR response (default true); false = wake this session.' },
      notify: { type: 'boolean', description: 'Show a Windows toast naming the PR (default true).' },
      intervalSec: { type: 'number', description: 'Polling interval in seconds (30–3600, default 300).' },
      activeHours: { type: 'string', description: 'Wake only inside these windows.' },
      observe: { type: 'boolean', description: 'Observe only, never inject.' },
    },
    async execute(args, exec) {
      const repo = String(args.repo).trim()
      if (!isValidRepo(repo)) return `[error: repo 要写成 owner/name，收到 "${repo}"]`
      const sessionId = callingSessionId(ctx, exec)
      if (!sessionId) return '[error: 拿不到当前会话 id，无法建守]'
      const state = S.readState()
      const id = watcherId('pr', repo, sessionId)
      const repoCheck = await gh.getRepo(repo)
      if (!repoCheck.ok) return `[error: 读不到仓库 ${repo}：${repoCheck.error}]`
      const cwd = exec?.agent?.session?.header?.cwd || ''
      const fresh = makeWatcher({ kind: 'pr', repo, sessionId, args, config: resolved, cwd })
      state.watchers[id] = state.watchers[id] ? updateWatcher(state.watchers[id], fresh) : fresh
      if (!S.writeState(state)) return '[error: 状态文件写入失败，检查状态目录权限]'
      startTimer(ctx, state.watchers[id])
      return `已建立 PR 响应守：${repo}${state.watchers[id].numbers.length ? `（PR #${state.watchers[id].numbers.join(', #')}）` : '（跟踪你本人的 open PR）'}`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'github_release_guard',
    description: 'Check whether a repository release is aligned: newest git tag, latest GitHub Release tag and (optionally) the published npm version must all agree. Prints a four-things-together checklist.',
    parameters: {
      repo: { type: 'string', required: true, description: 'owner/name' },
      packageName: { type: 'string', description: 'npm package to compare (e.g. dsh-github). Requires npm on PATH.' },
      branch: { type: 'string', description: 'Branch to inspect (default: the repository default branch).' },
    },
    async execute(args) {
      const repo = String(args.repo).trim()
      if (!isValidRepo(repo)) return `[error: repo 要写成 owner/name，收到 "${repo}"]`
      const info = await gh.getRepo(repo)
      if (!info.ok) return `[error: 读不到仓库 ${repo}：${info.error}]`
      const branch = String(args.branch || info.value.default_branch || 'main')
      const head = await gh.headCommit(repo, branch)
      const tag = await gh.latestTag(repo)
      const release = await gh.latestRelease(repo)
      let npmVersion = null
      if (args.packageName) {
        const res = await gh.runCommand('npm', ['view', String(args.packageName), 'version'], { timeoutMs: 30_000 })
        if (res.code === 0) npmVersion = String(res.stdout || '').trim()
      }
      const report = releaseChecklist({
        repo,
        branch,
        headSha: head.ok ? head.value?.sha : null,
        headMessage: head.ok ? head.value?.commit?.message : null,
        latestTag: tag.ok ? tag.value : null,
        releaseTag: release.ok ? release.value?.tag_name ?? null : null,
        npmVersion,
        packageName: args.packageName ? String(args.packageName) : null,
      })
      return renderReleaseChecklist(report)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'github_diagnose',
    description: 'Health check for dsh-GitHub: gh CLI, login, token scopes, state file writability, watcher count and last errors.',
    parameters: {},
    async execute() {
      const health = await ghHealth()
      const login = await gh.getLogin()
      const scopes = await tokenScopes()
      const state = S.readState()
      const rows = Object.values(state.watchers)
      const lines = ['dsh-GitHub 诊断：']
      lines.push(`版本：${SERVER_VERSION}`)
      lines.push(`gh：${health.ok ? `可用（${health.version}）` : `不可用（${health.error}）`}`)
      lines.push(`登录：${login || '未登录'}`)
      lines.push(`token scopes：${scopes.ok ? (scopes.scopes.join(', ') || '（空）') : `读取失败（${scopes.error}）`}`)
      lines.push(`状态目录：${S.stateDir()}${S.stateWritable() ? '（可写）' : '（不可写）'}`)
      lines.push(`状态文件：${S.stateFile()}`)
      lines.push(`守数量：${rows.length}`)
      for (const watcher of rows) {
        lines.push(`- ${watcher.repo}（${watcher.enabled === false ? '暂停' : watcher.observe ? '只观察' : '运行中'}）：上次轮询 ${W.ageText(watcher.lastPoll)}，上次唤醒 ${W.ageText(watcher.lastWake)}${watcher.lastError ? `，错误：${watcher.lastError}` : ''}`)
      }
      return lines.join('\n')
    },
  }))
}

/** Exported for tests: the pure pieces plus a few seams. */
export const __test = { makeWatcher, updateWatcher, watcherId, callingSessionId, watcherMatchesSession, psStringLiteral, pollOnce, POLL_INFLIGHT }
