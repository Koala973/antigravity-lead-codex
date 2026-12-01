<p align="center"><img src="img/logo.svg" alt="Antigravity Lead Codex 标志" width="96" /></p>
<h1 align="center">Antigravity Lead Codex</h1>
<p align="center"><a href="README.md">English</a> | <a href="README_ZH.md">简体中文</a></p>
<p align="center">
  <a href="https://github.com/Koala973/antigravity-lead-codex/releases"><img src="https://img.shields.io/badge/release-v2.0.1-7c3aed.svg" alt="Release v2.0.1" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT 许可证" /></a>
  <a href="https://github.com/Koala973/antigravity-lead-codex/actions/workflows/ci.yml"><img src="https://github.com/Koala973/antigravity-lead-codex/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI：Ubuntu、macOS 和 Windows" /> Ubuntu · macOS · Windows</a>
</p>

**给 Google Antigravity 里的 OpenAI Codex CLI 补上可视化控制台与 Computer Use 桥接。**

*不用再到藏在各处的工作树里翻 `codex exec` 日志。在侧栏里就能查看所有线程、实时额度和内联差异，还能一键诊断卡点。*

![前后对比：散落在多个终端的 Codex 任务，集中到一个 Antigravity 侧栏](img/before-after.png)

![操作演示：实时流、额度环、内联差异、一键诊断与停止、像素紫猫，最后发送到对话](img/demo-walkthrough.gif)

## 60 秒快速上手

**核心安装（`codex-console`，推荐）。** 需要启用 MCP Apps 的 Google Antigravity、已加入 `PATH` 的 Node.js `>= 22.5` 与 `npm`，以及 Codex CLI。原生启动器 [`bin/boot.mjs`](plugins/codex-console/bin/boot.mjs) 会在 Node 22.5–22.12 上按需补上 `--experimental-sqlite`。Windows 无需 Bash。

**macOS / Linux**

```bash
curl -fsSL https://raw.githubusercontent.com/Koala973/antigravity-lead-codex/main/scripts/install.sh | bash -s -- --console-only
```

**Windows PowerShell**（需要 `tar.exe`）——安装脚本依赖同目录文件，这条命令会先下载并解压源码，再执行安装。

```powershell
& { $ErrorActionPreference = 'Stop'; $src = Join-Path $env:TEMP ([guid]::NewGuid().ToString()); New-Item -ItemType Directory -Path $src | Out-Null; $archive = Join-Path $src 'source.tar.gz'; irm 'https://github.com/Koala973/antigravity-lead-codex/archive/refs/heads/main.tar.gz' -OutFile $archive; tar.exe -xzf $archive -C $src; if ($LASTEXITCODE -ne 0) { throw 'Could not extract the installer source.' }; & (Join-Path $src 'antigravity-lead-codex-main\scripts\install.ps1') --console-only }
```

*提示：先审阅脚本，再执行。* 可查看 [Bash 安装脚本](scripts/install.sh)和 [Windows 安装脚本](scripts/install.ps1)（后者调用 [`install.mjs`](scripts/install.mjs)）。

打开 Antigravity，点击右侧栏的 **`+`**，选择 **Antigravity Lead Codex**。如果线程列表为空，先运行一次 Codex CLI 初始化本地状态，再刷新控制台。

### Release 压缩包（预构建 UI）

从 [GitHub Releases](https://github.com/Koala973/antigravity-lead-codex/releases) 下载压缩包和 `SHA256SUMS.txt`，安装前校验 SHA-256。`--no-build` 会复用包内 UI，不再运行 Vite；`npm ci --omit=dev` 仍需安装生产依赖，因此这不是离线安装包。

```bash
shasum -a 256 -c SHA256SUMS.txt
tar -xzf antigravity-lead-codex-v2.0.1.tar.gz
cd antigravity-lead-codex-v2.0.1
bash scripts/install.sh --console-only --no-build
```

在 Windows 上，先用 `Get-FileHash -Algorithm SHA256 antigravity-lead-codex-v2.0.1.tar.gz` 计算哈希并与 `SHA256SUMS.txt` 核对，再用 `tar.exe -xzf antigravity-lead-codex-v2.0.1.tar.gz` 解压。进入解压后的目录，运行 `.\scripts\install.ps1 --console-only --no-build`。

## 核心亮点

- **实时线程与进度卡**：追踪本地 Codex 会话，在当前侧栏就能看到运行中的线程正在做什么。
- **额度环**：悬停查看五小时和每周的额度窗口，以及各自的重置时间。
- **内联差异与发送审查到对话**：查看变更文件，把选中的审查上下文发回 Antigravity 对话。
- **受管操作**：停止受管任务或后台操作、清理工作树、发起代码审查、查看实时事件日志，以及导出脱敏诊断。用 **诊断** 功能只读分析卡点。
- **默认英文界面**：可在设置中切换为简体中文（`zh-CN`），无需重启。
- **内置版本检测与更新**：支持定时静默检测远端发布版本（默认每 6 小时最多一次，可关闭），有新版本时在「设置」标签显示提醒角标，手动点击后校验完整性并同步更新相关插件，完成后尝试热重载或指引重启插件服务使新版本生效。
- **像素紫猫**：点一下工具栏的小猫，它会跳起来，冒出「喵～」气泡。

## 可选进阶组件

只想用控制台？不需要装其他组件。如果还想用调度和路由，把 `--console-only` 换成 `--all`；工作树调度需要 Git 和 Python `>= 3.10`。

- **`multi-agent-dispatch`**：在隔离的 Git 工作树中运行任务，使用跨平台锁，并在启动前先把运行预留记录写入台账。
- **`codex-auto-router`**：提供大脑与执行端的协作规则，以及用于调度的跨平台 Hook 守卫。
- **[CU Bridge](docs/CU_BRIDGE.md)**：让受管 Codex 任务申请只读 Computer Use 验证，形成回验闭环。主机、调度器、执行端与操作员的角色彼此隔离；凭据按任务发放、短期有效；敏感步骤交给人工；每个调度任务最多自动修复两轮。需要先配置 CU Bridge；它不会向执行端开放浏览器或桌面控制权。

## 文档与验证

从源码检出目录或解压后的 Release 目录运行诊断：macOS/Linux 用 `bash scripts/doctor.sh`，Windows 用 `.\scripts\doctor.ps1`。脚本会检查环境，并对 MCP 连接做冒烟测试。

- [架构](docs/ARCHITECTURE.md) · [能力说明](docs/CAPABILITIES.md) · [CU Bridge](docs/CU_BRIDGE.md) · [诊断指南](docs/DOCTOR.md)
- [变更日志](CHANGELOG.md) · [贡献指南](CONTRIBUTING.md) · [安全说明](SECURITY.md)
