---
title: "让 Hermes Agent 吃自己的狗粮：记一次 AI Agent 修 Bug 的实践"
date: 2026-12-06T13:50:00+08:00
draft: false
description: "从一个不起眼的错误开始，通过一路追问让 Hermes Agent 排查自身缺陷、修改验证、提交上游 PR 并跟进社区反馈的完整实践。"
tags:
  - "Hermes Agent"
  - "AI Agent"
keywords:
  - "Hermes Agent 修自己的 bug"
  - "AI Agent 开发实践"
  - "AI Agent 人机协作"
  - "agent 提 PR"
---

## 一、一个不起眼的错误

10 月 28 日早上收到 Hermes Agent 定时任务推来的美股盘后简报，正文内容正常送达，但末尾多了两行 `file-mutation` 报错提示：

```text
## Cronjob Response: 美股盘后简报
(job_id: 15d1af64ea6f)
...（简报正文略）...

⚠️ File-mutation verifier: 2 file edit(s) FAILED this turn despite any wording above that may suggest otherwise. Run `git status` or `read_file` to confirm what actually landed.
• `/opt/data/cache/scratch/parse_q.py` — [write_file] Refusing to overwrite `/opt/data/cache/scratch/parse_q.py`: `/opt/data/cache/scratch/parse_q.py` exists but this task has not seen its full current content (never read, patched withou…
• `/opt/data/cache/scratch/parse2.py` — [write_file] Refusing to overwrite `/opt/data/cache/scratch/parse2.py`: `/opt/data/cache/scratch/parse2.py` exists but this task has not seen its full current content (never read, patched without …
```

{{< chat title="session #1 · 排查报错" agent="Hermes" >}}
{{< msg role="user" >}}
这个早上 cron 最后这段 file-mutation 信息是什么问题，看着有报错？
{{< /msg >}}
{{< msg role="agent" action="查工具调用记录" >}}
报错是真的，但没有造成损坏。`write_file` 要求覆盖前先读过文件，这次要写的临时脚本和三天前遗留的同名文件撞了，被拦下后改用内联执行绕了过去。

顺带看了眼 `cache/scratch`，里面已经积了 100 多个历史临时文件、占了 18.4 MB，要不要顺手清掉？
{{< /msg >}}
{{< msg role="user" >}}
好，清理掉吧，另外后续 cron 执行创建的这种临时文件是不是也得执行完清理掉
{{< /msg >}}
{{< msg role="agent" action="执行清理 · 查源码" >}}
已用自带的 `prune_scratch_dir()` 清完，目录从 18.4 MB 降到 1.84 MB。

清理时注意到里面有个 `.last_prune` 文件，顺着查了下源码：配置里 `SCRATCH_MAX_IDLE_HOURS = 24`，理论上空闲超过 24 小时就该清理，但触发逻辑绑在进程级全局标志 `_scratch_pruned_once` 上，每个进程只清理一次。Gateway 长期不重启，就只在启动那一次清过，后面全靠堆积。
{{< /msg >}}
{{< /chat >}}

为什么有清理机制，但却没有正确执行呢？

## 二、追问出真正的方案

{{< chat title="session #2 · 摸清根因" agent="Hermes" >}}
{{< msg role="user" >}}
`_scratch_pruned_once` 这个机制是基于 Gateway 启动触发吗？正常情况会定时重启吗？
{{< /msg >}}
{{< msg role="agent" action="查调用链 · 进程状态" >}}
触发点是每个 Python 进程第一次调用 `get_scratch_dir(prune=True)`。当前 Gateway 已经连续运行了 5 天 4 小时，s6 只在进程退出时拉起，没有定时重启——所以实际上几乎永远不会再清。

修复方式是把置位挪到限流判断之后，因为每轮对话都会调用 `get_scratch_dir`，这样到时间就能触发。
{{< /msg >}}
{{< msg role="user" >}}
为什么放在限流后就可以触发清理了？另外检查一下上游最新代码是否还有这个问题
{{< /msg >}}
{{< msg role="agent" action="核查调用频率 · 检查上游" >}}
我说“每轮对话都会调用 `get_scratch_dir`”，这是**错的**——实际调用频率是每个新会话一次，而非每轮对话一次。上游最新代码依然存在同样问题。

真正的 bug 在于：标志位在限流检查之前就被置了 `True`，第一次机会被“未到窗口”吞掉，闸门却已经关上，之后任何会话都直接 return。
{{< /msg >}}
{{< msg role="user" >}}
清理是全局的吧？现在的问题是没有到达时间清理被置了错误状态导致本次会话再也无法触发 prune？但是如果有其他新会话到达时间也会再次触发 prune 吧？
{{< /msg >}}
{{< msg role="agent" action="起新进程实测 · 查 Gateway 线程" >}}
实测验证了一下：起一个新进程时 `_scratch_pruned_once` 初始值是 `False`，5 天的陈旧 `.last_prune`（10-23）立刻被刷新到 10-28。

所以清理不是全局的，是**进程级**的；新进程确实会重试，但 Gateway 里的“新会话”不是新进程——刚查了当前 Gateway 的 42 个线程全在同一个 PID 里，cron 也是线程。
{{< /msg >}}
{{< /chat >}}

既然确定是进程级的，那刚才的修复方案确定可行吗？

{{< chat title="session #3 · 敲定方案" agent="Hermes" >}}
{{< msg role="user" >}}
修复后，到达时间清理置状态后，再次到达时间还会触发清理吗？还是就只有一次机会？
{{< /msg >}}
{{< msg role="agent" action="重新核对逻辑 · 查主循环" >}}
仍然只有一次机会。那行改法只解决“第一次恰好在限流窗口内被错过”，解决不了 Gateway 长期运行只清一次。

我又查了 Gateway 的主循环，里面本来就有一个每 60 秒 tick 一次的 housekeeping 任务，可以保留原本的一次性标志，把周期清理挂到那里。
{{< /msg >}}
{{< msg role="user" >}}
一次性的标志和新的定时任务会不会有并发冲突？
{{< /msg >}}
{{< msg role="agent" action="核查并发容错" >}}
`_scratch_pruned_once` 根本不是锁，它是典型的无保护 check-then-act，只是一个幂等优化，本身不提供并发互斥。

核了下底层 `_prune_idle_entries` 的容错（逐条 `except OSError`、删除前重新校验），并发最坏后果只是同一目录被扫两遍，不会出错。
{{< /msg >}}
{{< msg role="user" >}}
现有方案的本意是什么？新方案的改动会不会导致其他问题？
{{< /msg >}}
{{< msg role="agent" action="挖原始 commit 2dcebe6471" >}}
翻了引入这段逻辑的原始提交 `2dcebe6471`，原本有三条设计意图：把临时文件从 tmpfs 搬到磁盘（防撑爆内存）、per-process 门闩让 fan-out 子进程保持便宜、1 小时 stamp 防跨进程惊群。

保留门闩本意、只修“闸门关早了”的实现错误，再单独挂 housekeeping 做周期清理，不会破坏原有约束。
{{< /msg >}}
{{< /chat >}}

前因后果、并发边界和历史设计意图都问透了，这才让它开始改代码。

## 三、改代码，提 PR

我让 Hermes 基于最新上游建分支、改代码、补测试，并核实没有引入回归。它改完源码、补好回归测试后，自动进入测试环节：

{{< chat title="session #4 · 修改与测试" agent="Hermes" >}}
{{< msg role="agent" action="完成两处改动 · 编写回归测试" >}}
两个改动已完成。现在写回归测试，先查看现有测试风格：

测试基础设施已清楚：`scratch_prune_spawns` fixture 会拦截 `spawn_prune`。现在写三个回归测试：
{{< /msg >}}
{{< msg role="agent" action="启动 pytest" >}}
现在运行测试，使用干净的 `HOME` 以避免测试隔离守卫：
{{< /msg >}}
{{< chat-gap text="7 分钟过去了，测试仍在运行" >}}
{{< msg role="user" >}}
这个测试要跑这么久吗？
{{< /msg >}}
{{< msg role="agent" action="查进程 · 收窄范围重跑" >}}
是我把范围放得太大了，`tests/gateway/` 下光涉及真实进程和 socket 的用例就有五百多个，全跑要几个小时。

收窄到相关模块重跑后 28 秒结束：`62 passed, 2 failed`。核对过那两个失败，在未改动的原始代码上同样存在，属于基线问题。
{{< /msg >}}
{{< /chat >}}

确认无回归后，它把改动整理成一个提交：

```text
ad521de68d  fix(scratch): a long-lived gateway prunes on the stamped hour, not once per process
4 files changed, 179 insertions(+), 12 deletions(-)
```

代码改完，接下来要送到上游：

{{< chat title="session #5 · GitHub 认证" agent="Hermes" >}}
{{< msg role="user" >}}
你能直接连接github操作吗？我想提个pr
{{< /msg >}}
{{< msg role="agent" action="检查环境与凭证" >}}
`git` 在，但没装 `gh`，`.env` 里也只有占位符。请你自己把 GitHub token 写进 `/opt/data/.env`（别贴在聊天里），写完我装上 `gh` 就能跑完整 PR 流程。
{{< /msg >}}
{{< msg role="user" >}}
我配置上了，你装一下gh，然后看看能看到我名下的Hermes仓库吗
{{< /msg >}}
{{< msg role="agent" action="安装 gh · 验证 token" >}}
`gh 2.63.2` 已装进持久卷 `/opt/data/bin/gh`，认证通过，能看到你名下的 `Liudon/hermes-agent`。Token 权限：能读你所有仓库、能建 PR。
{{< /msg >}}
{{< chat-gap text="推送分支，开始创建 PR" >}}
{{< msg role="agent" action="实际建 PR 时被拒" >}}
创建 PR 被 token 权限挡住了：能推你自己的 fork，但无权在上游仓库建 PR。两个办法：手动点链接创建，或者去 GitHub 给 `NousResearch/hermes-agent` 加上 `Pull requests: Read and write`。
{{< /msg >}}
{{< msg role="user" >}}
GitHub没有办法给别人仓库授予权限吧
{{< /msg >}}
{{< msg role="agent" action="核实规则 · 启动 gh auth login" >}}
你这个判断对 **fine-grained token** 是准确的——公开仓库只能只读，`Pull requests: write` 确实加不上去。其实给上游提 PR 本来就不需要上游写权限，有两条路都不涉及“给别人仓库授权”：换 Classic PAT，或者直接用 **`gh` 自带的 OAuth 授权**（推荐，不用建任何 token）。

我把 `gh` 的设备授权流程启动了。
{{< /msg >}}
{{< msg role="agent" action="生成设备码 · 进入等待授权状态" >}}
验证码已生成，我按回车让它进入等待授权状态了。请你在浏览器里完成这一步：

1. 打开 `https://github.com/login/device`
2. 输入验证码：`XXXX-XXXX`
3. 点击 **Authorize** 授权 GitHub CLI

授权完成后凭证只保存在本机 `~/.config/gh/hosts.yml`，不需要新建 token，也不需要给任何仓库单独授权。我先盯着等待结果。
{{< /msg >}}
{{< /chat >}}

我在手机端打开链接登录授权后，它就自动把凭证写进了机器上的 `hosts.yml` 文件。随后它在上游查了重，发现已有同根因的 open issue，于是在 PR 正文里做了关联，把 PR 建好并把链接和改动摘要发回来让我复核。

{{< figure src="pr-146046-mobile-summary.png" alt="手机端飞书收到 Hermes Agent 提交 PR #146046 后的反馈" caption="提完 PR #146046 后，Hermes 在手机端飞书发回的链接与改动摘要" align="center" class="phone-shot" >}}

## 四、跟进社区反馈

PR 提上去之后我隔几天让它查一次状态和有没有新评论，下面是其中一次的对话：

{{< chat title="session #6 · 跟进 PR 评论" agent="Hermes" >}}
{{< msg role="user" >}}
检查一下 PR 和评论进展
{{< /msg >}}
{{< msg role="agent" action="拉取评论 · 核实 CI 门禁" >}}
贡献者 `foma-agent` 指出改动撞了 CI 的 health 门禁：`gateway/run.py` 是历史超长文件，门禁按 `main` 的行数做棘轮、只许降不许升，我们净增了 17 行；他建议把新增的 housekeeping 函数搬到已存在的 `gateway/run_housekeeping_disk.py`。

已核实分支 5247 行、`main` 5230 行，确实触发了阻塞门禁。
{{< /msg >}}
{{< /chat >}}

它先核实确认确实卡住门禁后才动手，把相关清理函数挪进 `run_housekeeping_disk.py`，跑通检查把 health 门禁压回 `0 blocking` 后推送更新。

## 五、结局与体会

12 月 5 日收到结果：维护者整合了更完整的改动，将我作为贡献者重新提进另一个 PR（`#164386`）合入了 `main`。

完整走完这一趟，全程没写过什么复杂 Prompt，也没手动敲过几条命令，就是日常对话。但真正让整件事跑通的，是两边很清楚的分工：**人负责审查、提问、反问和追问，Agent 负责确认、执行和反馈。**

环境和 GitHub 访问配齐之后，查日志、翻源码、做受控实验、改代码、跑测试、查重、提 PR、跟进评论这些工作都是 Agent 来做；但方案结论仍然得人来把关。

对我来说，这大概就是和 Agent 协作开发最实用的节奏：**Agent 负责把工作量摊开，人负责在关键节点追问和踩刹车**；而任务也不是测试通过、PR 提上去就算完，上游真正接受才算闭环。

---

*对话引用与执行记录均整理自实际会话。*
