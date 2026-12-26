# dsh-turn-notify

自建的 DSH 会话通知插件，参考 `@telosmaylx/dsh-session-notify` 的思路重写，重点解决两件事：

1. **通知内容必须对应「这一轮」**：旧插件把每个会话最新的通知存在投影里，客户端看到
   `running: true → false` 就立即读投影；如果投影还是上一轮的（新通知尚未落盘/投影未刷新），
   就会把旧正文当成这一轮弹出来。
2. **页内 toast 不重复、不挡审批按钮**：系统通知弹成功就不再叠 toast；toast 仅作兜底，
   且 `pointer-events:none`，只留一个可点的小 ×。

## 结构

| 文件 | 作用 |
| --- | --- |
| `lib/index.js` | 宿主侧：订阅 `session/event`，在 `turn/end` 生成通知并写会话日志 + 投影 |
| `lib/client.js` | 客户端侧：订阅会话控制流，按投影序号判断是否推送 |
| `cordis.patch.yml` | bundle 挂载（id `dsh-turn-notify`） |
| `test/host.test.mjs` | 宿主单测：通知文案、轮次身份、投影状态 |
| `test/client.test.mjs` | 客户端单测：真实控制基线/增量、通知点击、审批提醒、toast 兜底 |
| `test/control-client.test.mjs` | 控制订阅单测：真实基线不重播、持久序号去重、重连/释放及审批后的完成规则 |

## 关键设计：轮次身份

宿主在写系统消息时带上：

```js
source: { kind: 'plugin:dsh-turn-notify', reasonKind, titleText, turn, endedAt }
```

投影单元 `dsh-turn-notify` 的状态是：

```js
{ kind, title, text, turn, endedAt, seq }
```

客户端在 DSH 0.4.0-alpha.1 上直接订阅会话控制流。`baseline` 只建立持久 `seq` 水位，**不会**重播旧完成通知；`projection` 中 `dsh-turn-notify` 的 `seq` 严格大于已提醒水位时，才从该轮完整值取标题和正文。`seq` 相同、早于水位或重放都不提醒，不依赖列表刚好刷新到某个瞬间。

客户端声明 `remote:session` 依赖后订阅控制流。宿主在插件的注入上下文注册会话投影，插件卸载时由宿主释放。

## 审批 / 提问提醒

- **权限审批**：由 `uiSession.pendingInteractions` 中真实的待处理审批对象提醒，正文含会话名和工具名。同一对象只提醒一次；下一次审批会再次提醒。审批后的对应完成不叠加“任务已完成”，之后的新一轮仍会正常提醒。
- **AI 提问**：真实待处理对象为 `question` / `plan-review` 时提醒
  「会话「X」正在等待你的回答」。
- 同一次审批/提问只提醒一次；两者都不依赖 `running` 边沿，点通知同样会跳到对应会话。

## 哪些会话会提醒

- **主会话**：完成 / 出错 / 中止 / 阻塞 / 达到上限时提醒；
- **子代理会话**（`origin === 'subagent'`）：不提醒——宿主侧不写投影，客户端也直接跳过；
- 完成通知由控制帧直接驱动，超时不会产生通用提醒。

## 点击通知跳转

系统通知的 `onclick`：

1. **已作为主会话打开的会话**（会话列表 `retainedBy.mainView > 0`）：一律走主视图，
   即使它曾在 sidechat 里出现过（「打开成对话」会留下历史线程记录，不能只按记录判断）；
2. **sidechat 子会话**会打开对应的父会话，保留主视图中的对话。
3. **普通会话**通过 `uiWorkspace.openSession(sessionId)` 打开。

> `ctx.sessions` 上并没有 `open()`，之前用它只会得到 `open-missing`。

**只有点击通知才会跳转**：不做「窗口重新获得焦点就跳」的兜底——那样用户只是手动切回
DSH 也会被强行带到某个会话，体验不可接受。（早期版本有过焦点兜底，已移除。）

兜底 toast 卡片本身不接收鼠标，但带一个可点的「查看」按钮，点击同样跳转。

排查用：最近 20 条 `notification / click / focus / mousedown-clear / open-ok / open-failed`
事件会写进 `localStorage['dsh-turn-notify.debug']`。

## 通知文案

只保留「哪个会话 + 结果」，不放大段回复或错误详情：

```text
会话「重构登录」已完成。
会话「连接问题」出错。
会话「需要审批的会话」需要审批（工具：bash），请前往处理。
```

## 安装和验证

在 DSH 的插件管理页安装或启用 `dsh-turn-notify`。如果已启用其他会话通知插件，可以停用其中一套，避免重复提醒。更新宿主代码后，完全退出再打开 DSH。

在插件仓库根目录运行测试。

```bash
node --test test/*.test.mjs
```

插件从 `DSH_HOME` 加载宿主依赖，并将投影注册、追加失败等记录写入该目录的 `turn-notify.log`。默认目录为 `~/.dsh`。

如需停用，在当前配置的插件管理页关闭该插件，重启 DSH。请保留其他插件的配置。
