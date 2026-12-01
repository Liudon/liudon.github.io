---
title: "Hermes Agent 容器重建后，Chromium 为什么无法启动？"
date: 2026-12-01T13:52:00+08:00
draft: false
description: "Hermes Agent 升级重建容器后，持久卷上残留的 SingletonLock 导致 Chromium 拒绝启动。本文梳理从故障排查、判断链分析到停止路径清理的完整修复方案。"
tags:
  - "Hermes Agent"
  - "Chromium"
  - "Docker"
  - "CDP"
keywords:
  - "Hermes Agent Chromium 无法启动"
  - "SingletonLock 残留"
  - "容器重建 hostname 变化"
  - "browser_launcher.py"
  - "SingletonCookie SingletonSocket"
---

## 前言

在经历了 [Hermes Agent v0.23.0 升级的 s6 权限踩坑](/posts/hermes-agent-v0-23-0-chrome-s6/) 后，我梳理了一遍 [Hermes Agent 的浏览器管理机制](/posts/hermes-agent-browser-management/)，顺手撤掉了自己维护的独立 Chrome 服务，把浏览器生命周期完全交给 Hermes 内置的 Chromium 管理，并把 profile 目录（`/opt/data/chrome-debug`）挂在持久卷上。

本以为这样就省心了，结果最近从 `0.23.0`（`2bd378ed`）升级到 `0.23.4`（`8fc03744`）并重建容器后，问题又来了。

升级过程本身很顺利：网关正常拉起，但调用内置浏览器却遇到了问题：

```text
The browser profile /opt/data/chrome-debug is in use by a Chromium in another
environment (a container or the host) that this process can neither reach nor
verify, so Hermes will not start a second browser on it. … if no browser runs
there any more, delete /opt/data/chrome-debug/SingletonLock.
```

可同一时刻在容器里执行 `ps -eo args | grep -c '[c]hrome-linux64'`，结果是 `0`。

**容器里明明一个 Chromium 进程都没有，为什么 Hermes 坚称有人在用？**

## 为什么会被判为「外来占用」？

先看 `/opt/data/chrome-debug` 目录，里面躺着三个符号链接，时间戳还停留在上一个容器时期：

```text
SingletonLock   -> 243fbeaa3637-7645
SingletonCookie -> 6917111065885507581
SingletonSocket -> /opt/data/cache/scratch/org.chromium.Chromium.Bt4InA/SingletonSocket
```

Chromium 用 `SingletonLock` 来保证同一份 profile 不会被多个实例同时写入，锁的内容格式是 `<hostname>-<pid>`。

在 Docker 部署下，容器每次重建都会分配新的容器 ID（也就是新的 `hostname`），而 profile 挂在持久卷上会跨容器保留。这就导致锁里记录的身份和新容器对不上了：

| 项目 | 旧容器时期 | 容器重建后 |
|---|---|---|
| 容器 `hostname` | `243fbeaa3637` | `d0a7a8d75b63` |
| `SingletonLock` 指向 | `243fbeaa3637-7645` | `243fbeaa3637-7645`（未变） |
| `SingletonSocket` 目标 | 存在 | 已不存在 |

沿着 `tools/browser_launcher.py` 走读代码，能看到完整的启动判断链：

1. `launch_chromium()` 走持久化分支，调用 `_start_shared()`。
2. 启动前先调用 `_foreign_holder(udd)` 检查 `SingletonLock` 中的 `(host, pid)`：
   - 如果 `pid` 是本机存活进程，且 `argv` 指向当前 profile 目录，直接附着复用；
   - 否则，只要 **`host != socket.gethostname()`**，或者存在跨 PID namespace 的 `launch record` 指向该 `pid`，就判定为「外来占用」；
   - 只有在 `host` 一致、`pid` 已死、且没有跨命名空间 record 指向它时，才会当作本环境崩溃残留直接接管。
3. 判为外来占用后，`_attach_foreign()` 会读取旁边的 `DevToolsActivePort` 尝试连接 CDP：连得上就复用，连不上就由 `_foreign_unreachable()` 抛出「请手删 `SingletonLock`」的错误，拒绝启动。

![启动时的判定：读取 SingletonLock，判断持有者是否外来；外来则先尝试通过记录的端口做 CDP 附着，连不上才拒绝启动](startup-refusal-mechanism.png)

[上一篇](/posts/hermes-agent-browser-management/)提到过，Hermes 对跨环境残留锁保持保守策略，宁可拒绝也不覆盖，避免两个 Chromium 同时写坏同一份 profile。但在 **「持久卷 + 容器重建」** 的部署形态下，每次升级都会换 `hostname`，这把锁就会从「保护机制」变成结构性的必现故障。

> 顺带一提，如果在 Compose 里固定了 `hostname`，第一条判据不会触发，但残留的跨命名空间 `launch record` 同样会走入这条拒绝分支，上游的 [Issue #147739](https://github.com/NousResearch/hermes-agent/issues/147739) 对应的就是这条分支问题。

## 为什么不能在启动时自动清锁？

既然当前容器里没有 Chromium，启动时检测到 `SingletonLock` 连不上，直接删掉不就好了？

这条路走不通，核心原因在于**启动那一刻的证据不足**。

对于新容器来说，它对旧容器（或宿主机、其他共享同一份持久卷的容器）一无所知：

- 看不到其他环境的进程表；
- 连不上旧容器的 `DevToolsActivePort`；
- 正常停止时，`launch record`（位于 `$HOME/.local/state/hermes/gateway-locks/browser-shared-profiles/<digest32>/`）也已经被删掉了，新容器手里没有任何持久证据。

也就是说，在**启动阶段**，「上一个已销毁容器留下的死锁」和「另一个仍在运行的容器正在使用的活锁」，在当前容器看来长得一模一样。如果在启动时盲目自动清锁，一旦猜错，就会导致两个 Chromium 同时写入同一份 profile。

如果把判断直接交给 Chromium 自己处理呢？实测拉起镜像里的 Chromium 会发现，不同锁状态和 profile 状态下，Chromium 自身有时能启动、有时又拒绝，行为并不可靠。因此，判断与清理责任不能寄希望于 Chromium，只能由 Hermes 自己承担。

既然启动时永远缺少证据，那么**唯一证据齐全的时机，就是停止路径**：浏览器刚被 Hermes 自己停掉，此时它知道自己是谁、停掉了哪个 `pid`、这份 profile 归自己管。

## 修复方案：在停止路径清理自己留下的锁

对应的修复已经提交为 PR [#159935](https://github.com/NousResearch/hermes-agent/pull/159935)。

整个修复思路可以概括为三点：**找准时机、严格校验、安全删除**。

![停止路径：原有「终止浏览器 → 删除 launch record」之间，插入一段带锁保护的清理，三条判据成立才动手，顺序为 Cookie、Socket、Lock，任一失败保留 Lock](stop-path-cleanup.png)

### 1. 挂在加锁区间内，避免并发插队

在 `_stop_locked()`（最后一个持有者停止）和 `_reap_record()`（回收孤儿进程）中，新增调用 `_reclaim_owned_singletons(user_data_dir, pid)`。

调用点位于进程确认退出之后、`record.unlink()` 删除记录之前，并且全程在既有的 `records_lock` 互斥锁保护内。在这段窗口里，其他 launcher 无法针对同一目录并发启动新的浏览器。

### 2. 三条判据同时成立才允许清理

为了防止 PID 复用或误删其他实例的锁，`_reclaim_owned_singletons()` 必须同时满足三个条件才动手：

1. **进程已退出**：`_pid_alive(pid)` 为假；
2. **无其他本地占用**：`_browser_running_on(user_data_dir)` 为假，确认没有其他本地 Chromium 正在使用该目录；
3. **锁内身份匹配**：`_singleton_owner(user_data_dir)` 解析出的 `(hostname, pid)` 正好等于本机 `hostname` 与刚停掉的 `pid`。

只要有一条不满足，就原样保留，绝不越权清理。

### 3. 只删符号链接，且 `SingletonLock` 最后删

实际执行删除的 `_unlink_singleton()` 有两个约束：

- **只删符号链接**：如果遇到同名的普通文件，一律跳过不删，也不跟随链接目标；
- **严格按顺序删除**：依次删除 `SingletonCookie` → `SingletonSocket` → 最后 `SingletonLock`。

把 `SingletonLock` 放在最后是因为它才是「profile 正在被占用」的核心标识：如果前面的 Cookie 或 Socket 因权限等问题删不掉，函数会立即中止并**保留 `SingletonLock`**，防止一个清理到一半的目录在外部看来像空闲一样。同时，清理失败只会记录日志、不会向上抛出异常中断正常的停止流程。

### 修复效果对比

在 Docker 中用两代 `hostname` 不同的容器挂载同一份 bind 卷上的 profile，容器 A 正常停止（触发 `cleanup_all_browsers()`）后再启动容器 B，对比基线版本（`v0.23.4`）与修复后的结果：

| 阶段 | 基线版本（未修复） | 修复后 |
|---|---|---|
| 容器 A 启动（`7908bc0e013c`） | 成功 | 成功 |
| `docker stop` 耗时 | 0.37 s | 0.47 s |
| 停止后浏览器进程 | 已退出 | 已退出 |
| 停止后三个 `Singleton*` | **全部残留** | **已清理** |
| 停止后 `launch record` | **已删除**（`files: {}`） | **已删除**（`files: {}`） |
| 容器 B 启动（`929373eb4e15`，同一目录） | **被拒**：提示删 `SingletonLock` | **正常启动** |

`docker stop` 总耗时仅从 0.37 s 增加到 0.47 s（清理步骤本身耗时约 0.16–0.25 s），容器 B 重建后可以直接复用同一份 profile 正常启动。

当然，这套方案也有明确边界：它覆盖的是正常退出与孤儿回收路径；如果容器遭遇 `SIGKILL`、OOM 或宿主机断电，进程没有机会走停止路径，锁依然会留下。这类极端场景需要另外的机制处理。

## 临时恢复方式

在包含该修复的版本合入发布前，如果升级重建容器后正好卡在这个报错上，可以按以下步骤手动恢复：

```bash
# 1. 确认锁里的 hostname 与当前容器不一致
readlink /opt/data/chrome-debug/SingletonLock   # 形如 243fbeaa3637-7645
hostname

# 2. 确认当前容器内没有 Chromium 进程在跑
ps -eo args | grep -c '[c]hrome-linux64'        # 期望为 0

# 3. 确认旧容器（或其他共享该持久卷的环境）已完全停止后，删除三个符号链接
rm -f /opt/data/chrome-debug/Singleton{Lock,Cookie,Socket}
```

> 如果 `hostname` 一致却依然被拒，可以顺便检查一下 `$HOME/.local/state/hermes/gateway-locks/browser-shared-profiles/` 下是否还有跨代残留的 `launch record` JSON 文件，一并清理即可。

## 总结

回头看，这个问题的成因非常清晰：**持久卷让浏览器 profile 的生命周期跨越了容器，而 `SingletonLock` 却把锁的身份绑定在了随容器重建而变化的 `hostname` 和 `pid` 上。**

因为启动阶段无法跨容器验证旧实例是否真的退出，修复必须回到信息最完整的**停止路径**——在 `records_lock` 保护下确认归属后，按 `Cookie → Socket → Lock` 的顺序清理自己留下的符号链接。

相关链接：

- [NousResearch/hermes-agent#147739](https://github.com/NousResearch/hermes-agent/issues/147739)
- [NousResearch/hermes-agent#159935](https://github.com/NousResearch/hermes-agent/pull/159935)
