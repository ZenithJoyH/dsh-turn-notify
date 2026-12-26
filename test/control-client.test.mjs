import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const KEY = 'dsh-turn-notify'
const settle = () => new Promise((resolve) => setImmediate(resolve))
const notice = (seq, text = '本轮已完成。') => ({ seq, title: '任务已完成', text, endedAt: 5, kind: 'completed', turn: seq })
const projectionFrame = (seq, id = 's', value = notice(seq)) => ({
  type: 'projection', sessionId: id, seq,
  changes: [{ key: KEY, val: value }],
})
const baselineFrame = (id = 's', seq = 2, value = notice(seq, '旧正文')) => ({
  type: 'baseline',
  value: { projections: id === null ? {} : { [id]: { asOfSeq: seq, values: value === null ? {} : { [KEY]: value } } } },
})

function boot() {
  const notices = []
  const calls = []
  let api
  let dispose
  const window = { __ModuleLoader__: { load: (m) => {
    const plugin = m.factory(() => ({}))
    assert.ok(plugin.inject.includes('remote:session'), 'the client must declare access to remote.session.control')
    api = plugin.apply } } }
  const prior = globalThis.Notification
  class Notification {
    static permission = 'granted'
    static requestPermission() { return Promise.resolve('granted') }
    constructor(title, options) { notices.push({ title, options }) }
    close() {}
  }
  globalThis.Notification = Notification
  vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), { window, Notification })
  const byId = { s: { running: true, displayTitle: '主会话', projectionValues: {} } }
  const listListeners = new Set()
  const pending = new Map()
  const pendingListeners = new Set()
  const queued = []
  const waiters = []
  let controlOpened = false
  function emit(frame) {
    const value = frame
    if (waiters.length) waiters.shift()({ done: false, value })
    else queued.push(value)
  }
  function start() {}
  function baseline(id = 's', value = notice(2, '旧正文')) {
    const frame = baselineFrame(id, 2, value)
    emit(frame)
    return settle()
  }
  function send(frame) { emit(frame); return settle() }
  const control = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const next = await new Promise((resolve) => waiters.push(resolve))
        if (next.done) return
        yield next.value
      }
    },
  }
  const ctx = {
    sessions: { list: {
      getSnapshot: () => ({ byId }),
      subscribe: (fn) => { listListeners.add(fn); return () => listListeners.delete(fn) },
    } },
    uiSession: { pendingInteractions: {
      getSnapshot: () => pending,
      subscribe: (fn) => { pendingListeners.add(fn); return () => pendingListeners.delete(fn) },
    } },
    connection: { generation: { subscribe: () => () => {} } },
    get(key) { return {
      uiSession: { pendingInteractions: {
        getSnapshot: () => pending,
        subscribe: (fn) => { pendingListeners.add(fn); return () => pendingListeners.delete(fn) },
      } },
    }[key] },
    effect(fn) { dispose = fn() },
    remote: {
      $stream({ open, ended }) {
        controlOpened = true
        const iterator = open(new AbortController().signal)[Symbol.asyncIterator]()
        if (!controlOpened) throw new Error('stream stub bug')
        start()
        return {
          [Symbol.asyncIterator]() {
            return { next: async () => {
              const item = await iterator.next()
              return { done: false, value: { value: item.value, generation: 0, accept() { calls.push('accept') } } }
            }, return: () => iterator.return?.() }
          },
          dispose() { return iterator.return?.() },
        }
      },
      session: { control: () => control },
    },
  }
  const r = {
    ctx, byId, notices, calls, pending, pendingListeners, listListeners,
    fireList() { for (const fn of listListeners) fn() },
    firePending() { for (const fn of pendingListeners) fn() },
    start, baseline, send,
    async finish() { emit(null); await settle(); await settle() },
    apply() { api(ctx) },
    dispose() { dispose(); if (prior === undefined) delete globalThis.Notification; else globalThis.Notification = prior; return settle() },
    get controlHasWaiter() { return waiters.length > 0 },
  }
  return r
}

test('control stream opens lazily; baseline does not alert, a fresh control event alerts once', async () => {
  const r = boot()
  r.apply()
  assert.equal(r.controlHasWaiter, true, '$stream started the async generator')
  await r.baseline()
  assert.equal(r.notices.length, 0, 'baseline is not a completion event')
  await r.send(projectionFrame(7))
  assert.equal(r.notices.length, 1)
  assert.equal(r.notices[0].options.body, '本轮已完成。')
  await r.dispose()
})

test('proof of consumption: the loop took the frame and called accept exactly once', async () => {
  const r = boot()
  r.apply()
  await r.baseline()
  assert.equal(r.calls.filter((c) => c === 'accept').length, 1)
  await r.send(projectionFrame(8))
  assert.equal(r.calls.filter((c) => c === 'accept').length, 2)
  await r.dispose()
})

test('duplicate notice seq does not repeat; seq increment by one alerts exactly once', async () => {
  const r = boot()
  r.apply()
  await r.baseline()
  await r.send(projectionFrame(7))
  await r.send(projectionFrame(7))
  assert.equal(r.notices.length, 1, 'same projected seq is deduped')
  await r.send(projectionFrame(8))
  assert.equal(r.notices.length, 2)
  await r.send(projectionFrame(8))
  assert.equal(r.notices.length, 2, 'duplicate of the new seq is deduped')
  await r.dispose()
})

test('event envelope seq cannot make a stale/replayed notice fresh', async () => {
  const r = boot()
  r.apply()
  await r.baseline('s', notice(10, '旧正文'))
  await r.send(projectionFrame(11, 's', notice(10, '旧正文')))
  assert.equal(r.notices.length, 0, 'higher envelope seq cannot make the already-seen projected seq fresh')
  await r.dispose()
})

test('a replay after a higher accepted projection is silent, next projected seq alerts', async () => {
  const r = boot()
  r.apply()
  await r.baseline('s', notice(10, '旧正文'))
  await r.send(projectionFrame(9, 's', notice(9)))
  assert.equal(r.notices.length, 0)
  await r.send(projectionFrame(11, 's', notice(11, '新正文')))
  assert.equal(r.notices.length, 1)
  await r.send(projectionFrame(10, 's', notice(10, '重放旧正文')))
  assert.equal(r.notices.length, 1)
  await r.dispose()
})

test('subagent and non-notice projection changes stay silent', async () => {
  const r = boot()
  r.byId.s.origin = 'subagent'
  r.apply()
  await r.baseline()
  await r.send(projectionFrame(9))
  assert.equal(r.notices.length, 0)
  await r.dispose()
})

test('pending approval stays independent; its immediately following completion is absorbed, a later turn still alerts', async () => {
  const r = boot()
  r.apply()
  await r.baseline()
  const approval = { key: 'approval:a1', sessionId: 's', toolName: 'bash' }
  r.pending.set('s', approval)
  r.firePending()
  assert.equal(r.notices.length, 1)
  assert.equal(r.notices[0].title, '需要权限审批')
  await r.send(projectionFrame(9, 's', notice(9, '审批后完成的同一轮。')))
  assert.equal(r.notices.length, 1, 'approval and completion of the same round are one alert')
  await r.send(projectionFrame(10, 's', notice(10, '下一轮完成。')))
  assert.equal(r.notices.length, 2, 'the normal reminder for a distinct later notice is preserved')
  assert.equal(r.notices[1].options.body, '下一轮完成。')
  await r.dispose()
})

test('unsubscribe releases the pending listener and all owned resources', async () => {
  const r = boot()
  r.apply()
  await r.baseline()
  assert.equal(r.pendingListeners.size, 1)
  await r.dispose()
  assert.equal(r.pendingListeners.size, 0)
  assert.equal(r.listListeners.size, 0)
})
