/**
 * Offline integration smoke test: mount the plugin against a mock host.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { readFileSync } from 'node:fs'

import { apply, SERVER_VERSION } from '../lib/index.js'

const PKG_VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version

function mockHost({ sessionId = 's1', idle = true } = {}) {
  const tools = new Map()
  const routes = []
  const delivered = []
  const disposers = []
  const ctx = {
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    agents: {
      get(id) {
        return id === sessionId ? {
          id,
          status: idle ? 'idle' : 'running',
          followup(message) { delivered.push(message) },
          steer(message) { delivered.push(message) },
        } : undefined
      },
      currentInitiator() { return { id: sessionId } },
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => { routes.pop() }
      },
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    on() {},
  }
  return { ctx, tools, routes, delivered, disposers }
}

test('apply registers seven tools with valid schemas', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-github-smoke-'))
  const old = process.env.DSH_GITHUB_STATE
  process.env.DSH_GITHUB_STATE = dir
  try {
    const { ctx, tools, routes, disposers } = mockHost()
    apply(ctx, {})
    await new Promise((resolve) => setTimeout(resolve, 950))
    assert.deepEqual([...tools.keys()].sort(), [
      'github_diagnose', 'github_pr_watch', 'github_release_guard',
      'github_watch_ack', 'github_watch_start', 'github_watch_status', 'github_watch_stop',
    ])
    const start = tools.get('github_watch_start')
    assert.equal(start.parameters.type, 'object')
    assert.deepEqual(start.parameters.required, ['repo'])
    assert.equal(typeof start.execute, 'function')
    assert.equal(routes.length, 1)
    assert.equal(routes[0].path, '/dsh-github')
    for (const dispose of disposers) dispose()
  } finally {
    if (old === undefined) delete process.env.DSH_GITHUB_STATE
    else process.env.DSH_GITHUB_STATE = old
    rmSync(dir, { recursive: true, force: true })
  }
})

test('github_watch_start reports a clear error when the repo is unreadable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-github-smoke-'))
  const old = process.env.DSH_GITHUB_STATE
  process.env.DSH_GITHUB_STATE = dir
  try {
    const { ctx, tools, disposers } = mockHost()
    apply(ctx, {})
    await new Promise((resolve) => setTimeout(resolve, 50))
    const result = await tools.get('github_watch_start').execute(
      { repo: 'not-a-repo' },
      { agent: { id: 's1' } },
    )
    assert.match(String(result), /owner\/name/)
    // Offline mode (DSH_GITHUB_OFFLINE=1) makes the repo probe fail cleanly.
    const offline = await tools.get('github_watch_start').execute(
      { repo: 'o/r' },
      { agent: { id: 's1' } },
    )
    assert.match(String(offline), /读不到|offline/i)
    for (const dispose of disposers) dispose()
  } finally {
    if (old === undefined) delete process.env.DSH_GITHUB_STATE
    else process.env.DSH_GITHUB_STATE = old
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HTTP status route answers JSON without leaking internals', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-github-smoke-'))
  const old = process.env.DSH_GITHUB_STATE
  process.env.DSH_GITHUB_STATE = dir
  try {
    const { ctx, routes, disposers } = mockHost()
    apply(ctx, {})
    await new Promise((resolve) => setTimeout(resolve, 950))
    const route = routes[0]
    let status = 0
    let body = ''
    const res = {
      writeHead(code) { status = code },
      end(text) { body = String(text ?? '') },
    }
    await route.handler({ method: 'GET', url: '/dsh-github/state' }, res)
    assert.equal(status, 200)
    const parsed = JSON.parse(body)
    assert.equal(parsed.schemaVersion, 1)
    assert.equal(parsed.version, SERVER_VERSION)
    assert.equal(SERVER_VERSION, PKG_VERSION, 'SERVER_VERSION 必须与 package.json 同步')
    assert.deepEqual(parsed.watchers, [])
    assert.doesNotMatch(body, /token|secret/i)
    for (const dispose of disposers) dispose()
  } finally {
    if (old === undefined) delete process.env.DSH_GITHUB_STATE
    else process.env.DSH_GITHUB_STATE = old
    rmSync(dir, { recursive: true, force: true })
  }
})

test('delivery observer pins persisted sessions chronologically and skips missing sessions', async () => {
  const { ctx, disposers } = mockHost()
  const pinned = []
  ctx.schedule = { async catalog() { return [
    { title: '修 repo #2', lastDelivery: { targetSessionId: 'new', deliveredAt: '2026-12-11T10:02:00Z' } },
    { title: '修 repo #1', lastDelivery: { targetSessionId: 'old', deliveredAt: '2026-12-11T10:01:00Z' } },
    { title: '修 repo #0', lastDelivery: { targetSessionId: 'missing', deliveredAt: '2026-12-11T10:00:00Z' } },
    { title: 'unrelated', lastDelivery: { targetSessionId: 'other', deliveredAt: '2026-12-11T10:03:00Z' } },
    { title: '修 repo #3', target: { sessionId: 'reserved' } },
  ] } }
  ctx.workspaceController = { async pinSession({ sessionId }) {
    if (sessionId === 'missing') throw Object.assign(new Error('missing'), { code: 'session/not-found' })
    pinned.unshift(sessionId)
  } }
  try {
    apply(ctx, {})
    await new Promise(resolve => setTimeout(resolve, 3200))
    assert.deepEqual(pinned, ['new', 'old'])
  } finally { for (const dispose of disposers) dispose() }
})
