import { test } from 'node:test'
import assert from 'node:assert/strict'

/** Browser surface for client logic; tests never open a real window. */
function makeEnv() {
  const notifications = []
  const toasts = []
  let loaded = bundleDef
  class FakeNotification {
    static permission = 'granted'
    static requestPermission() { return Promise.resolve('granted') }
    constructor(title, opts) { this.title = title; this.opts = opts; notifications.push(this) }
    close() {}
  }
  const element = () => ({
    style: { cssText: '' }, children: [], textContent: '',
    setAttribute() {},
    appendChild(child) { this.children.push(child); return child },
    addEventListener(type, fn) { this.__listeners = this.__listeners || {}; this.__listeners[type] = fn },
    remove() { this.removed = true },
  })
  const winListeners = {}
  const docListeners = {}
  const storage = {
    data: {},
    get length() { return Object.keys(this.data).length },
    key(i) { return Object.keys(this.data)[i] },
    getItem(k) { return this.data[k] ?? null },
    setItem(k, v) { this.data[k] = String(v) },
  }
  const document = {
    body: { children: [], appendChild(el) { this.children.push(el); toasts.push(el) } },
    querySelector() { return null },
    createElement() { return element() },
    addEventListener(type, fn) { docListeners[type] = fn },
    removeEventListener(type) { delete docListeners[type] },
  }
  globalThis.window = {
    focus() {}, localStorage: storage,
    addEventListener(type, fn) { winListeners[type] = fn },
    removeEventListener(type) { delete winListeners[type] },
    __ModuleLoader__: { load(def) { loaded = def; bundleDef = def } },
  }
  globalThis.document = document
  globalThis.Notification = FakeNotification
  globalThis.requestAnimationFrame = (fn) => fn()
  return {
    notifications, toasts, winListeners, docListeners,
    async load() {
      await import('../lib/client.js')
      assert.ok(bundleDef, 'client bundle registered')
      loaded = bundleDef
      return loaded.factory(() => { throw new Error('no require') })
    },
  }
}

const KEY = 'dsh-turn-notify'
const waitFor = async () => { await new Promise((resolve) => setImmediate(resolve)) }
let bundleDef = null

function makeCtx(byId, options = {}) {
  const listeners = new Set()
  const pendingListeners = new Set()
  const opened = []
  const pending = options.pending ?? new Map()
  let ready
  let stopped
  const control = {
    async *[Symbol.asyncIterator]() {
      while (!stopped) {
        const frame = await new Promise((resolve) => { ready = resolve })
        ready = undefined
        if (frame === null) return
        yield frame
      }
    },
  }
  return {
    opened, pending,
    async baseline(id, seq, notice) {
      await waitFor()
      assert.equal(typeof ready, 'function', 'real control adapter must await next baseline')
      ready({ type: 'baseline', value: { projections: { [id]: { asOfSeq: seq, values: { [KEY]: notice } } } } })
      await waitFor(); await waitFor()
    },
    async projection(id, seq, body, supplied = {}) {
      await waitFor()
      assert.equal(typeof ready, 'function', 'control adapter must be listening for the completion frame')
      ready({ type: 'projection', sessionId: id, seq, changes: [{ key: KEY, val: { seq, title: '任务已完成', endedAt: Date.now(), text: body, ...supplied } }] })
      await waitFor(); await waitFor()
    },
    get(name) {
      if (name === 'uiSession') return { pendingInteractions: {
        getSnapshot: () => pending,
        subscribe: (fn) => { pendingListeners.add(fn); return () => pendingListeners.delete(fn) },
      } }
      if (name !== 'uiWorkspace' || options.noWorkspace) return undefined
      return { openSession(id) { if (options.refuseWorkspace) return false; opened.push(id) } }
    },
    firePending() { pendingListeners.forEach((fn) => fn()) },
    pendingListenerCount: () => pendingListeners.size,
    sessions: {
      open(id) { opened.push(id) },
      list: {
        getSnapshot: () => ({ byId }),
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
      },
    },
    remote: {
      $stream({ open }) {
        const iterator = open(new AbortController().signal)[Symbol.asyncIterator]()
        return {
          [Symbol.asyncIterator]() { return this },
          async next() {
            const item = await iterator.next()
            if (item.done) return item
            // The adapter's iterator entry, unlike an async generator yield, is consumed directly.
            return { done: false, value: { value: item.value, generation: 0, accept() {} } }
          },
          dispose() { stopped = true; ready?.(null); return iterator.return?.() },
        }
      },
      session: { control: () => control },
    },
    effect(fn) { this.__dispose = fn() },
    fire() { listeners.forEach((fn) => fn()) },
    dispose() { if (this.__dispose) this.__dispose() },
  }
}

test('旧投影不会触发推送，新投影才推送（内容对应本轮）', async () => {
  const env = makeEnv()
  const mod = await env.load()
  const byId = {
    s1: {
      running: true,
      displayTitle: '排查通知',
      projectionValues: { [KEY]: { seq: 5, endedAt: 1000, text: '会话「旧任务」已完成。', title: '任务已完成' } },
    },
  }
  const ctx = makeCtx(byId)
  mod.apply(ctx)
  await ctx.baseline('s1', 5, { seq: 5, endedAt: 1000, text: '会话「旧任务」已完成。', title: '任务已完成' }) // 已建立基线；列表只是同一轮结束的提示

  // 本轮结束，但投影仍是上一轮的
  byId.s1.running = false
  ctx.fire()
  await waitFor()
  assert.equal(env.notifications.length, 0, '旧投影不得推送')

  // 新投影到达（endedAt 晚于本轮开始）
  await ctx.projection('s1', 9, '会话「排查通知」已完成：修好了。')
  ctx.fire()
  await waitFor()
  assert.equal(env.notifications.length, 1)
  assert.match(env.notifications[0].opts.body, /修好了/)
  assert.equal(env.toasts.length, 0, '系统通知成功时不叠页内 toast')

  // 点击通知 → 跳到对应会话（优先 uiWorkspace.openSession）
  env.notifications[0].onclick()
  assert.deepEqual(ctx.opened, ['s1'], '点击通知调用 uiWorkspace.openSession(会话 id)')
  ctx.dispose()
})

test('窗口获得焦点不会自动跳转，只有点击通知才跳转', async () => {
  const env = makeEnv()
  const mod = await env.load()
  const byId = {
    s3: { running: true, displayTitle: 'A', projectionValues: { [KEY]: { seq: 1, endedAt: 1, text: '', title: '' } } },
  }
  const ctx = makeCtx(byId)
  mod.apply(ctx)
  await ctx.baseline('s3', 1, { seq: 1, endedAt: 1, text: '', title: '' })
  byId.s3.running = false
  await ctx.projection('s3', 2, '会话「A」已完成。', { endedAt: Date.now() })
  ctx.fire()
  await waitFor()

  // 不再注册 focus 自动跳转：窗口切回来不会带你去任何会话
  assert.equal(typeof env.winListeners.focus, 'undefined', '不应注册 focus 自动跳转')
  assert.deepEqual(ctx.opened, [])

  // 只有点击通知才跳转
  env.notifications[0].onclick()
  assert.deepEqual(ctx.opened, ['s3'])
  ctx.dispose()
})

test('sidechat 子会话点击通知时开在右侧边栏，而不是主视图', async () => {
  const env = makeEnv()
  const mod = await env.load()
  const tabs = []
  globalThis.window.localStorage.setItem('dsh.sidechat.v1.threads.parent-1', JSON.stringify([{ childId: 'sc1', topic: '' }]))
  const byId = {
    sc1: { running: true, displayTitle: '侧聊', projectionValues: { [KEY]: { seq: 1, endedAt: 1, text: '', title: '' } } },
  }
  const sidebar = { openTab(kind, opts) { tabs.push({ kind, opts }) } }
  const ctx = makeCtx(byId, { sidebar })
  mod.apply(ctx)
  await ctx.baseline(Object.keys(byId)[0], 1, { seq: 1, endedAt: 1, text: '', title: '' })
  byId.sc1.running = false
  await ctx.projection('sc1', 2, '会话「侧聊」已完成。', { endedAt: Date.now() })
  ctx.fire()
  await waitFor()
  env.notifications[0].onclick()
  assert.equal(tabs.length, 0, 'sidebar.openTab targets the active host surface, not an arbitrary parent')
  assert.deepEqual(ctx.opened, ['parent-1'], 'select the owning main conversation instead of opening the child in main')
  ctx.dispose()
})

test('已作为主会话打开的会话，即使有 sidechat 历史记录也走主视图', async () => {
  const env = makeEnv()
  const mod = await env.load()
  const tabs = []
  globalThis.window.localStorage.setItem('dsh.sidechat.v1.threads.parent-2', JSON.stringify([{ childId: 'wasSide', topic: '' }]))
  const byId = {
    wasSide: {
      running: true,
      displayTitle: '引用回复插件',
      retainedBy: { mainView: 1 },
      projectionValues: { [KEY]: { seq: 1, endedAt: 1, text: '', title: '' } },
    },
  }
  const sidebar = { openTab(kind, opts) { tabs.push({ kind, opts }) } }
  const ctx = makeCtx(byId, { sidebar })
  mod.apply(ctx)
  await ctx.baseline(Object.keys(byId)[0], 1, { seq: 1, endedAt: 1, text: '', title: '' })
  byId.wasSide.running = false
  await ctx.projection('wasSide', 2, '会话「引用回复插件」已完成。', { endedAt: Date.now() })
  ctx.fire()
  await waitFor()
  env.notifications[0].onclick()
  assert.equal(tabs.length, 0, '不应再开成侧聊')
  assert.deepEqual(ctx.opened, ['wasSide'], '应打开主会话')
  ctx.dispose()
})

test('no workspace control stays on the current view and releases the pending listener', async () => {
  const env = makeEnv()
  const mod = await env.load()
  const byId = {
    s5: { running: true, displayTitle: 'C', projectionValues: { [KEY]: { seq: 1, endedAt: 1, text: '', title: '' } } },
  }
  const ctx = makeCtx(byId, { noWorkspace: true })
  mod.apply(ctx)
  await ctx.baseline('s5', 1, { seq: 1, endedAt: 1, text: '', title: '' })
  byId.s5.running = false
  await ctx.projection('s5', 2, '会话「C」已完成。', { endedAt: Date.now() })
  ctx.fire()
  await waitFor()
  assert.equal(ctx.pendingListenerCount(), 1)
  env.notifications[0].onclick()
  assert.deepEqual(ctx.opened, [])
  ctx.dispose()
  assert.equal(ctx.pendingListenerCount(), 0)
})

test('审批/提问挂起时立即提醒且同一审批只提醒一次', async () => {
  const env = makeEnv()
  const mod = await env.load()
  // The actual uiSession snapshot is a Map of class-shaped objects, not a
  // synthetic pendingInteraction string/projection embedded in list rows.
  const approval = { key: 'approval:a1', sessionId: 's6', toolName: 'bash' }
  const byId = {
    s6: { running: true, displayTitle: '审批会话', projectionValues: { 'dsh-turn-notify-approval': { id: 'stale', toolName: 'old-tool', body: 'old body' } } },
  }
  const ctx = makeCtx(byId)
  mod.apply(ctx)
  await ctx.baseline('s6', 1, { seq: 1, title: '任务已完成', text: '', endedAt: 1 })
  assert.equal(env.notifications.length, 0, 'old projection without a live approval is not a reminder')
  ctx.pending.set('s6', approval)
  ctx.firePending()
  assert.equal(env.notifications.length, 1)
  assert.equal(env.notifications[0].title, '需要权限审批')
  assert.match(env.notifications[0].opts.body, /会话「审批会话」需要审批/)
  assert.match(env.notifications[0].opts.body, /bash/)
  assert.doesNotMatch(env.notifications[0].opts.body, /old-tool|old body/)
  ctx.fire(); ctx.firePending()
  assert.equal(env.notifications.length, 1, 'same pending object does not repeat')
  await ctx.projection('s6', 2, '审批后完成。')
  assert.equal(env.notifications.length, 1, 'the completion immediately after approval is absorbed')
  await ctx.projection('s6', 3, '下一轮正常完成。')
  assert.equal(env.notifications.length, 2, 'a different next completion still alerts')
  ctx.pending.delete('s6'); ctx.firePending()
  const nextApproval = { ...approval, key: 'approval:a2' }
  ctx.pending.set('s6', nextApproval); ctx.firePending()
  assert.equal(env.notifications.length, 3, 'new approval object notifies even if descriptor key is reused')
  ctx.pending.delete('s6'); ctx.firePending()
  const question = { key: 'question:q1', sessionId: 's6', kind: 'plan-review', questions: [] }
  ctx.pending.set('s6', question); ctx.firePending()
  assert.equal(env.notifications.length, 4)
  assert.equal(env.notifications[3].title, 'AI 正在向你提问')
  assert.match(env.notifications[3].opts.body, /会话「审批会话」正在等待你的回答/)
  ctx.pending.set('s6', { ...question, key: 'question:q2' }); ctx.firePending()
  assert.equal(env.notifications.length, 5)
  ctx.dispose()
})

test('子代理会话完成不推送（避免「任务已结束」噪音）', async () => {
  const env = makeEnv()
  const mod = await env.load()
  const byId = {
    sub1: {
      running: true,
      origin: 'subagent',
      displayTitle: '角色：执行者 (worker)，任务',
      projectionValues: {},
    },
  }
  const ctx = makeCtx(byId)
  mod.apply(ctx)
  await ctx.baseline('sub1', 1, { seq: 1, title: '', text: '' })
  byId.sub1.running = false
  ctx.fire()
  await waitFor()
  assert.equal(env.notifications.length, 0)
  assert.equal(env.toasts.length, 0)
  ctx.dispose()
})

test('系统通知不可用时才用页内 toast 兜底', async () => {
  const env = makeEnv()
  globalThis.Notification.permission = 'denied'
  const mod = await env.load()
  const byId = {
    s2: {
      running: true,
      displayTitle: '降级会话',
      projectionValues: { [KEY]: { seq: 1, endedAt: 1, text: '', title: '' } },
    },
  }
  const ctx = makeCtx(byId)
  mod.apply(ctx)
  await ctx.baseline('s2', 1, { seq: 1, endedAt: 1, text: '', title: '' })
  byId.s2.running = false
  await ctx.projection('s2', 2, '会话「降级会话」已完成。', { endedAt: Date.now() })
  ctx.fire()
  await waitFor()
  assert.equal(env.notifications.length, 0)
  assert.equal(env.toasts.length, 1, 'toast 兜底出现')
  const toastRoot = env.toasts[0]
  assert.equal(toastRoot.style.cssText.includes('pointer-events:none'), true, 'toast 容器不拦截鼠标')
  const card = toastRoot.children[0]
  assert.match(card.style.cssText, /pointer-events:none/, 'toast 卡片不拦截鼠标，避免挡住审批按钮')
  const viewBtn = card.children.find((c) => c.textContent === '查看')
  assert.ok(viewBtn, '兜底 toast 带「查看」入口')
  viewBtn.__listeners.click({ stopPropagation() {} })
  assert.deepEqual(ctx.opened, ['s2'], '点「查看」跳到对应会话')
  ctx.dispose()
})

test('completion freshness uses the durable Host seq when the notification projection already has one', async () => {
  const env = makeEnv()
  const mod = await env.load()
  const byId = { 'new-session': {
    running: true, displayTitle: 'reattached',
    projectionValues: { [KEY]: { seq: 12, endedAt: 1, text: 'old text', title: 'old title' } },
  } }
  const ctx = makeCtx(byId)
  mod.apply(ctx)
  await ctx.baseline('new-session', 12, { seq: 12, endedAt: 1, text: 'old text', title: 'old title' })
  byId['new-session'].running = false
  ctx.fire()
  await new Promise((resolve) => setTimeout(resolve, 350))
  assert.equal(env.notifications.length, 0, 'old seq does not become fresh because of wall clock')
  await ctx.projection('new-session', 13, 'current text', { endedAt: 1, title: 'current title' })
  ctx.fire()
  await new Promise((resolve) => setTimeout(resolve, 350))
  assert.equal(env.notifications.length, 1, 'higher Host seq is sufficient even without a high wall-clock value')
  assert.equal(env.notifications[0].opts.body, 'current text')
  ctx.dispose()
})
