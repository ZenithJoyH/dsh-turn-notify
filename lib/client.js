/* dsh-turn-notify. Read completions from the Host control stream. A baseline
 * sets the high-water mark after connection or reconnect. Only later projection
 * updates can notify. Pending interactions are observed independently. */
window.__ModuleLoader__.load({
  id: 'dsh-turn-notify',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    exports.name = 'turn-notify-client'
    exports.inject = ['sessions', 'uiSession', 'connection', 'remote', 'remote:session']

    var TAG = 'dsh-turn-notify'
    var KEY = 'dsh-turn-notify'
    var TOAST_TTL_MS = 10000
    var TOAST_MAX = 3

    function log(msg) {
      try { console.log('[' + TAG + '-client] ' + msg) } catch (e) { /* noop */ }
    }

    exports.apply = function apply(ctx) {
      var list = ctx.sessions.list
      var pushedApprovals = new Map() // sessionId -> 是否已为该次审批提醒过
      var pushedQuestions = new Map() // sessionId -> 是否已为该次提问提醒过
      var permissionRequested = false
      var debugEvents = []

      // The control stream reports fresh projections directly. The durable
      // notice sequence is the de-dup token: reconnect baselines never alert.
      var notifiedSeq = new Map()
      var notifiedApprovalIds = new Set()
      var controlDisposed = false
      var controlStream = null
      function seqOf(p) {
        return p && typeof p.seq === 'number' && isFinite(p.seq) && p.seq > 0 ? p.seq : 0
      }
      function frameNotice(frame) {
        if (!frame || frame.type !== 'projection' || typeof frame.sessionId !== 'string') return
        var row = snapshotOf(frame.sessionId)
        if (row && row.origin === 'subagent') return
        var seq = typeof frame.seq === 'number' && isFinite(frame.seq) ? frame.seq : 0
        for (var change of frame.changes || []) {
          if (change.key !== KEY) continue
          var pv = change.val
          var noticeSeq = seqOf(pv)
          var token = noticeSeq > 0 ? noticeSeq : seq
          if (!pv || !pv.text || token <= 0 || token <= (notifiedSeq.get(frame.sessionId) || 0)) continue
          notifiedSeq.set(frame.sessionId, token)
          // Approval has its own channel. The following completion change
          // must not look like a second 'task completed' reminder.
          if (notifiedApprovalIds.has(frame.sessionId)) {
            notifiedApprovalIds.delete(frame.sessionId)
            continue
          }
          notify(pv.title || '任务已完成', pv.text, frame.sessionId)
        }
      }
      function frameBaseline(frame) {
        if (!frame || frame.type !== 'baseline' || !frame.value || !frame.value.projections) return
        var projections = frame.value.projections
        for (var id of Object.keys(projections)) {
          var block = projections[id]
          var notice = block && block.values && block.values[KEY]
          var token = notice ? Math.max(seqOf(notice), typeof block.asOfSeq === 'number' ? block.asOfSeq : 0) : 0
          if (token > (notifiedSeq.get(id) || 0)) notifiedSeq.set(id, token)
        }
      }
      function watchControl() {
        if (controlDisposed) return
        try {
          var remote = ctx.remote
          if (!remote || typeof remote.$stream !== 'function' || !remote.session || typeof remote.session.control !== 'function') return
          var physical = remote.$stream({
            name: 'turn-notify control',
            open: function (signal) { return remote.session.control(signal) },
            ended: function (accepted) {
              return new Error(accepted ? 'notification control stream ended' : 'notification control stream ended before baseline')
            }
          })
          var current = { physical: physical, iterator: physical[Symbol.asyncIterator](), generation: 0, hasBaseline: false }
          controlStream = current
          ;(async function consume() {
            try {
              for (;;) {
                var result = await current.iterator.next()
                if (result.done || controlDisposed || controlStream !== current) return
                var item = result.value
                var frame = item.value
                if (item.generation !== current.generation) {
                  current.generation = item.generation
                  current.hasBaseline = false
                }
                if (frame && frame.type === 'baseline') {
                  if (current.hasBaseline) throw new Error('duplicate notification control baseline')
                  frameBaseline(frame)
                  current.hasBaseline = true
                } else {
                  if (!current.hasBaseline) throw new Error('notification control update before baseline')
                  frameNotice(frame)
                }
                if (typeof item.accept === 'function') item.accept()
              }
            } catch (error) {
              if (controlDisposed || controlStream !== current) return
              log('notification control stream unavailable: ' + (error && error.message ? error.message : error))
            }
          })()
        } catch (error) {
          log('notification control subscription unavailable: ' + error.message)
        }
      }

      /** 记录最近的通知/点击/聚焦事件（写 localStorage，便于排查点击是否真的到达渲染进程）。 */
      function debugEvent(name, id) {
        try {
          debugEvents.push({ t: Date.now(), event: name, id: id || '' })
          if (debugEvents.length > 20) debugEvents.shift()
          window.localStorage.setItem('dsh-turn-notify.debug', JSON.stringify(debugEvents))
        } catch (e) { /* 隐私模式等，忽略 */ }
      }

      function snapshotOf(id) {
        try {
          var snap = list.getSnapshot()
          return snap && snap.byId ? snap.byId[id] : null
        } catch (e) { return null }
      }

      // A pair of current pending objects may reuse one descriptor key. Keep
      // the object identity as well: an answered request followed by another
      // request of the same kind must notify again. This record is not a
      // replacement for observing the live uiSession map.
      function pendingRecords() {
        try {
          var ui = typeof ctx.get === 'function' ? ctx.get('uiSession') : null
          var records = ui && ui.pendingInteractions && typeof ui.pendingInteractions.getSnapshot === 'function'
            ? ui.pendingInteractions.getSnapshot() : null
          return records && typeof records.forEach === 'function' ? records : new Map()
        } catch (e) { return new Map() }
      }

      function checkPending(records) {
        for (var id of pushedApprovals.keys()) {
          if (!records.has(id)) pushedApprovals.delete(id)
        }
        for (var qid of pushedQuestions.keys()) {
          if (!records.has(qid)) pushedQuestions.delete(qid)
        }
        records.forEach(function (pending, id) {
          if (!pending || typeof pending !== 'object') return
          // PendingApproval has toolName; PendingQuestion/PlanReview expose kind.
          if (Object.prototype.hasOwnProperty.call(pending, 'toolName')) {
            if (pushedApprovals.get(id) !== pending) {
              pushedApprovals.set(id, pending)
              notifiedApprovalIds.add(id)
              var name = (snapshotOf(id) || {}).displayTitle || ''
              var tool = typeof pending.toolName === 'string' ? pending.toolName : ''
              var body = name
                ? ('会话「' + name + '」需要审批' + (tool ? '（工具：' + tool + '）' : '') + '，请前往处理。')
                : '会话需要权限审批，请前往处理。'
              notify('需要权限审批', body, id)
            }
          } else if (pending.kind === 'question' || pending.kind === 'plan-review') {
            if (pushedQuestions.get(id) !== pending) {
              pushedQuestions.set(id, pending)
              var qname = (snapshotOf(id) || {}).displayTitle || ''
              var qbody = qname ? ('会话「' + qname + '」正在等待你的回答，请前往处理。') : '会话正在等待你的回答，请前往处理。'
              notify('AI 正在向你提问', qbody, id)
            }
          }
        })
      }

      /** 如果是 sidechat 子会话，从 localStorage 里找出它的父会话 id。 */
      function sidechatParentOf(id) {
        try {
          var prefix = 'dsh.sidechat.v1.threads.'
          var ls = window.localStorage
          for (var i = 0; i < ls.length; i += 1) {
            var key = ls.key(i)
            if (typeof key !== 'string' || key.indexOf(prefix) !== 0) continue
            var list = JSON.parse(ls.getItem(key) || '[]')
            if (!Array.isArray(list)) continue
            for (var j = 0; j < list.length; j += 1) {
              if (list[j] && list[j].childId === id) return key.slice(prefix.length)
            }
          }
        } catch (e) { /* localStorage 不可用则当普通会话 */ }
        return ''
      }

      function openSession(id) {
        // 先看这个会话当前是不是已经作为主会话打开着（被主视图 retain）。
        // sidechat 的「打开成对话」会留下历史线程记录，如果只按记录判断，会把
        // 已经变成主会话的会话错误地塞回侧边栏。
        var inMainView = false
        try {
          var snap = list.getSnapshot()
          var row = snap && snap.byId ? snap.byId[id] : null
          inMainView = !!(row && row.retainedBy && (row.retainedBy.mainView || 0) > 0)
        } catch (e) { /* 列表不可用时按侧聊记录判断 */ }

        // sidechat 子会话要开在右侧边栏里，不能塞进主视图（否则就变成「打开成一个主会话」）。
        var parentId = inMainView ? '' : sidechatParentOf(id)
        var ws = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : null
        if (!parentId && ws && typeof ws.openSession === 'function') {
          try {
            var refusal = ws.openSession(id)
            if (refusal === false) {
              debugEvent('open-failed', id)
              return
            }
            debugEvent('open-ok', id)
            log('open session via uiWorkspace: ' + id)
            return
          } catch (e) {
            debugEvent('open-failed', id)
            log('uiWorkspace.openSession failed: ' + (e && e.message ? e.message : e))
          }
        }
        // A sidebar action is scoped to the on-screen parent. Navigate to the
        // parent first; a subsequent click can open the matching side chat if
        // its remembered tab is not already active. Never replace the main view
        // with this side conversation just because navigation was not immediate.
        try {
          if (parentId && ws && typeof ws.openSession === 'function') {
            var result = ws.openSession(parentId)
            debugEvent(result === false ? 'open-failed' : 'parent-selected', id)
            return
          }
        } catch (e) {
          debugEvent('open-failed', id)
        }
        if (parentId) return
        debugEvent('open-missing', id)
        try { if (typeof window !== 'undefined' && window.focus) window.focus() } catch (e) { /* noop */ }
      }

      function notify(title, body, id) {
        var shown = false
        try {
          if (typeof Notification !== 'undefined') {
            if (Notification.permission === 'granted') {
              var n = new Notification(title, {
                body: body,
                tag: TAG + ':' + Date.now(),
                silent: false,
              })
              shown = true
              debugEvent('notification', id)
              try {
                n.onclick = function () {
                  debugEvent('click', id)
                  openSession(id)
                  try { if (typeof window !== 'undefined' && window.focus) window.focus() } catch (e) { /* noop */ }
                  n.close()
                }
              } catch (e) { /* noop */ }
              log('notification shown: ' + title)
            } else if (Notification.permission === 'default' && !permissionRequested) {
              permissionRequested = true
              log('requesting notification permission')
              var req = Notification.requestPermission()
              if (req && typeof req.then === 'function') {
                req.catch(function () { /* ignore */ })
              }
            }
          }
        } catch (e) { /* unsupported -> toast */ }
        if (!shown) showToast(title, body, id)
      }

      function showToast(title, body, id) {
        if (typeof document === 'undefined') return
        try {
          var root = document.querySelector('[data-dsh-turn-notify-root]')
          if (!root) {
            root = document.createElement('div')
            root.setAttribute('data-dsh-turn-notify-root', '')
            root.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483000;display:flex;flex-direction:column;gap:8px;pointer-events:none;font-family:system-ui,sans-serif'
            document.body.appendChild(root)
          }
          var el = document.createElement('div')
          el.style.cssText = 'position:relative;pointer-events:none;background:rgba(28,30,38,0.96);color:#f5f6f8;padding:10px 26px 10px 14px;border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,0.35);max-width:340px;min-width:220px;opacity:0;transform:translateY(8px);transition:opacity 0.2s,transform 0.2s'
          var t1 = document.createElement('div')
          t1.textContent = title
          t1.style.cssText = 'font-size:13px;font-weight:600;line-height:1.5'
          var t2 = document.createElement('div')
          t2.textContent = body
          t2.style.cssText = 'font-size:12px;line-height:1.5;opacity:0.8;margin-top:2px'
          el.appendChild(t1)
          el.appendChild(t2)
          var close = function () { el.remove() }
          // 兜底通道也给一个「查看」入口：toast 本体不接收鼠标（避免遮挡审批按钮），
          // 只有这个小按钮可点。
          if (id) {
            var open = document.createElement('button')
            open.textContent = '查看'
            open.style.cssText = 'pointer-events:auto;position:absolute;right:22px;top:6px;border:0;background:transparent;color:#9db4ff;opacity:0.9;font-size:12px;line-height:1.4;cursor:pointer;padding:2px 4px'
            open.addEventListener('click', function (ev) {
              ev.stopPropagation()
              openSession(id)
              close()
            })
            el.appendChild(open)
          }
          var x = document.createElement('button')
          x.textContent = '×'
          x.setAttribute('aria-label', 'close')
          x.style.cssText = 'pointer-events:auto;position:absolute;top:4px;right:6px;border:0;background:transparent;color:#f5f6f8;opacity:0.55;font-size:14px;line-height:1;cursor:pointer;padding:2px 4px'
          x.addEventListener('click', function (ev) { ev.stopPropagation(); close() })
          el.appendChild(x)
          while (root.children.length >= TOAST_MAX) root.firstChild.remove()
          root.appendChild(el)
          requestAnimationFrame(function () {
            el.style.opacity = '1'
            el.style.transform = 'translateY(0)'
          })
          setTimeout(close, TOAST_TTL_MS)
        } catch (e) { /* no DOM */ }
      }

      function cleanup() {
        controlDisposed = true
        var activeControl = controlStream
        controlStream = null
        if (activeControl) { try { activeControl.physical.dispose() } catch (e) { /* noop */ } }
        try {
          if (typeof document !== 'undefined') {
            var root = document.querySelector('[data-dsh-turn-notify-root]')
            if (root) root.remove()
          }
        } catch (e) { /* noop */ }
        log('unloaded')
      }

      // 只在用户点击通知时跳转。不做「窗口获得焦点就跳」的兜底——那样用户只是
      // 手动切回 DSH 也会被强行带到某个会话，体验不可接受。
      var disposePending = function () {}
      var uiSession = typeof ctx.get === 'function' ? ctx.get('uiSession') : null
      var pendingSource = uiSession && uiSession.pendingInteractions
      if (pendingSource && typeof pendingSource.subscribe === 'function') {
        disposePending = pendingSource.subscribe(function () { checkPending(pendingRecords()) })
      }
      checkPending(pendingRecords())
      watchControl()

      function teardown() {
        disposePending()
        cleanup()
      }
      if (typeof ctx.effect === 'function') {
        ctx.effect(function () { return teardown })
      } else if (typeof ctx.onDispose === 'function') {
        ctx.onDispose(teardown)
      }
    }

    return module.exports
  },
})
