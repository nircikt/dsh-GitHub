# dsh-GitHub

> 给 DSH 会话装一个 GitHub 值班员：仓库有需要处理的变化时叫醒会话，醒来后按仓库规则把事办了。

dsh-GitHub 是 DeepSeek Harness（DSH）的会话级插件。它轮询一个或多个 GitHub 仓库，只把真正需要处理的 issue、PR 回应和发布状态变化交给当前会话，并保证同一件事不会反复叫醒你。

## 功能

- **盯 issue** — 轮询仓库的 issue 列表，按标签、作者、状态、草稿、是否只关注新评论等规则过滤。
- **盯 PR 回应** — 跟踪 open PR 的新评论、新 review 和分支上的新 commit；自己发的评论和 review 不算新动态。
- **叫醒会话** — 只在会话空闲时注入一条用户轮次；会话忙时自动顺延，不打断正在输入的内容。
- **自动开新对话干活（默认）** — 新 issue **和 PR 新回应**（新评论 / review / 外来 commit）都通过宿主 Schedule 建一次性 `new` 任务，宿主自动开**全新对话**并运行 prompt，不依赖任何会话存活或空闲；同时弹 Windows 通知告诉你「哪个插件、哪条 bug / 哪个 PR」。prompt 自带对应内容（issue 正文或 PR 的评论/review/commit 原文）加完整目标链：判断问题是否成立 → 修 → 跑单测+E2E → 推送 GitHub → 更新 magpie → 回复 issue/PR → `github_watch_ack` 收口。可用 `autoSession:false` 退回旧的「叫醒当前会话」模式。
- **收口** — `github_watch_ack` 给条目打上已处理标签（可选评论），并推进水位，同一条不会再叫醒。
- **发布检查** — `github_release_guard` 对比最新 git tag、最新 GitHub Release 和（可选的）npm 版本，输出「四件事是否同批」的清单。
- **只观察模式** — 记录「本轮本来会唤醒哪几条」，不真正注入，适合先跑几天看噪音。
- **限流与冷却** — 单条守每小时最多 6 次唤醒，会话每小时最多 12 次；刚处理过的条目 3 分钟内不再叫醒。
- **活跃时段** — 只在指定时段唤醒，支持多段和跨夜（如 `22:00-02:00`）。
- **隔离工作区** — 可选在一次性 `git worktree` 里干活，不碰主工作区。
- **可观测** — `github_diagnose` 和只读 HTTP 路由 `/dsh-github/state` 给出每条守的上次轮询、上次唤醒、未唤醒原因和错误。
- **凭证不落地** — 所有 GitHub 调用走已登录的 `gh` CLI；返回给模型和写入状态文件的文本统一脱敏。

## 工具

| 工具 | 作用 |
|---|---|
| `github_watch_start` | 开始盯一个仓库的 issue（可配 goal、goalChain、autoSession、notify、过滤、时段、上限、只观察、隔离） |
| `github_watch_stop` | 停止当前会话对某个仓库的守望 |
| `github_watch_status` | 列出所有守的状态、上次轮询/唤醒、未唤醒原因和错误 |
| `github_watch_ack` | 收口一条 issue/PR：打已处理标签，可选评论，推进水位 |
| `github_pr_watch` | 盯 PR 的新评论 / review / 外来 commit（可配 goal、goalChain、autoSession、notify、numbers、时段、只观察；默认只盯你本人的 open PR） |
| `github_release_guard` | 检查 tag / Release / npm 是否对齐，输出发布清单 |
| `github_diagnose` | 体检：gh CLI、登录、token scopes、状态目录可写性、守数量与错误 |

## 快速开始

在 DSH 会话里让 agent 调用：

```text
github_watch_start({ repo: "owner/name", goal: "处理这个仓库的 issue" })
```

之后收到类似消息：

```text
【dsh-GitHub】owner/name 有 2 条新动态
目标：处理这个仓库的 issue
条目：
#12 登录页崩溃（标签: bug）
https://github.com/owner/name/issues/12
#15 文档错别字
https://github.com/owner/name/issues/15
处理完调用 github_watch_ack({ repo, number, note }) 收口，同一条不会反复叫醒。
```

处理完：

```text
github_watch_ack({ repo: "owner/name", number: 12, note: "已修，见 PR #13" })
```

### 自动修 bug（默认模式）

不用你盯着会话——新 issue 一到，宿主自动开一个新对话跑完整流程，并弹通知告诉你是什么 bug、哪个插件：

```text
github_watch_start({
  repo: "nircikt/magpie-musicbuddy",
  goal: "把这个 plugin 的 issue 修掉",
  autoSession: true,          // 默认 true
  notify: true,               // 默认 true，Windows toast
  goalChain: "判断 bug → 修 → 跑单测+E2E → 推送 GitHub → 更新 magpie → 回复 issue → github_watch_ack 收口"
})
```

新对话收到的 prompt 自带 issue 编号、标题、链接、正文和上面的目标链，会自主执行到收口。想退回「只叫醒当前会话」：设 `autoSession:false`。

PR 新回应（评论 / review / 外来 commit）同样自动开新对话，prompt 会带上评论/review 原文和目标链：

```text
github_pr_watch({
  repo: "nircikt/magpie-musicbuddy",
  goal: "按 PR review 把改动收尾",
  autoSession: true,
  notify: true,
  goalChain: "判断 review 要求 → 修 → 跑单测+E2E → 推送 GitHub → 更新 magpie → 回复 PR → github_watch_ack 收口"
})
```

更多用法：

```text
# 只在工作时段唤醒
github_watch_start({ repo: "owner/name", activeHours: "09:00-12:00,14:00-23:00" })

# 只看新评论（push、改标签不叫醒）
github_watch_start({ repo: "owner/name", onlyNewComments: true })

# 先观察三天，不真正叫醒
github_watch_start({ repo: "owner/name", observe: true })

# 盯 PR 回应
github_pr_watch({ repo: "owner/name" })
```

## 过滤规则

`github_watch_start` 支持：

| 参数 | 说明 |
|---|---|
| `labels` | 只处理带这些标签之一的条目 |
| `ignoreLabels` | 命中任一标签就跳过 |
| `trustedBots` | 机器人放行名单（默认 `dependabot[bot]`、`renovate[bot]`） |
| `skipBots` | 跳过机器人（默认开） |
| `skipClosed` | 跳过已关闭（默认开） |
| `skipDrafts` | 跳过草稿 PR（默认开） |
| `onlyNewComments` | 只在有新评论时唤醒 |

## 安装

这是 DSH 插件，需要装进 profile，`npm i` 不会让它生效。**只通过 GitHub 分发，不发 npm**：

```bash
dsh plugin --profile desktop add github:nircikt/dsh-GitHub
```

装完重载宿主。开发时用 `file:` 安装，新增文件后重新同步 profile。

## 配置

插件行支持三项配置，都有默认值：

```yaml
- id: dsh-github
  name: dsh-github
  config:
    brandName: dsh-GitHub
    defaultAckLabel: 'dsh-github:done'
    defaultIntervalSec: 300
```

- `brandName`：唤醒抬头和状态文本里的品牌名；
- `defaultAckLabel`：收口时默认打的标签；
- `defaultIntervalSec`：新建守的默认轮询间隔（秒，30–3600）。

## 状态文件

`~/.dsh/state/dsh-github/watchers.json`（可用环境变量 `DSH_GITHUB_STATE` 覆盖目录）。

- 写入是原子写（临时文件 + rename），并保留 `.bak` 备份；
- 配置字段以盘上为准：轮询过程中用户暂停/停止的守，不会被这一轮旧快照写回运行中；
- 水位按条目合并，收口写入的 `handledAt` 不会被并发轮询覆盖。

## 安全边界

- **凭证不出插件**：全部通过已登录的 `gh` CLI 调用，插件进程不读 token 明文；
- **返回统一脱敏**：token、Authorization 头、password 类参数在出插件前替换；
- **只在空闲时注入**：会话忙时只记下「等待原因」，不排队打断；
- **写评论要确认**：`github_watch_ack` 打标签本身是人的确认动作；要发评论必须显式传 `confirm: true`；
- **轮询有延迟**：延迟等于轮询间隔，不是 webhook；
- **HTTP 状态路由只读**：`/dsh-github/state` 和 `/dsh-github/diagnose` 只返回 JSON，不提供写入口。

## 已知边界

- 服务端改动要重载宿主才生效；
- 真实 token 失效时，`github_diagnose` 会给出错误，但不会自动重新登录；
- 发布检查里的 npm 版本需要本机 PATH 上有 `npm`；
- 只支持 GitHub；不支持其他代码托管平台。

## 开发

```bash
npm test            # 离线单测 + 冒烟（不联网、不调 gh）
```

测试覆盖过滤、活跃时段、冷却限流、水位合并、PR 水位、脱敏、发布清单和状态文件读写。

## License

MIT
