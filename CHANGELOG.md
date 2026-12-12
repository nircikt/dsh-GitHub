# dsh-GitHub 更新记录

## 0.1.5 — 2026-12-12

**修复自动会话 ack 丢失、toast 注入、轮询重叠与版本漂移。**

1. 自动会话 watcher 匹配：新会话 sessionId 与 watcher.sessionId 不同，原
   `github_watch_ack` 用 `watcherId(repo, sessionId)` 查不到 watcher。现在
   `watcherMatchesSession()` 认 `watcher.sessionId` 或持久化的
   `pinnedSessions`；`pinDelivered()` pin 成功后立即把 sessionId 写进 watcher；
   `mergePollResult()` 合并去重并保留两边的 pins（上限 100）。
2. pin 标题过滤同时认 Issue 的 `修 <repo> #N` 与 PR 的 `处理 PR <repo> #N`。
3. ack cursor 必须在 `addLabel` / `addComment` **之后** 再读 `updated_at`，
   否则标签变更会把游标推过刚产生的事件，同一条反复触发。
4. PowerShell toast 文案走 `psStringLiteral()`：控制字符清除、240 字截断、
   单引号翻倍，杜绝 `$(...)` 与双引号逃逸造成的注入；`redact()` 覆盖 token。
5. `POLL_INFLIGHT` 防止一次性启动轮询与 interval 定时轮询重叠；两个进程
   不会重复 dispatch 同一条 PR/Issue。
6. `SERVER_VERSION` 与 `package.json` 版本一致（smoke 测试断言）。

`test/audit10-fixes.test.mjs` 9 条回归；`node scripts/test.mjs` 47/47 绿；
变异验证（去掉 ps 转义 / watcher 匹配 / pin 合并 / inflight 守卫）分别使
对应测试变红，恢复后全绿。
