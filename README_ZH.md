<p align="center"><img src="img/logo.svg" alt="Antigravity Lead Codex 标志" width="88" /></p>
<h1 align="center">Antigravity Lead Codex</h1>
<p align="center">
  <a href="https://koala973.github.io/antigravity-lead-codex/app.html?demo=1&lang=zh-CN"><strong>在线交互演示</strong></a> ·
  <a href="README.md">English</a> ·
  <a href="README_ZH.md">简体中文</a>
</p>
<p align="center">
  <a href="https://github.com/Koala973/antigravity-lead-codex/releases"><img src="https://img.shields.io/badge/release-v2.2.0-7c3aed.svg" alt="Release v2.2.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.0-red.svg" alt="MITNC-1.0 许可证" /></a>
  <a href="https://github.com/Koala973/antigravity-lead-codex/actions/workflows/ci.yml"><img src="https://github.com/Koala973/antigravity-lead-codex/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI：Ubuntu、macOS 和 Windows" /></a>
</p>

在 Google Antigravity 侧栏里直接管理本地 OpenAI Codex 任务。不用翻散落的终端日志，实时看进度、半途直接纠偏、点一下审批命令、逐行批注代码改动。

[打开免安装在线演示](https://koala973.github.io/antigravity-lead-codex/app.html?demo=1&lang=zh-CN) — 浏览器里直接体验完整控制台界面，无需本地安装（支持 `?demo=1&lang=zh-CN&theme=dark&tab=overview`，也可以直接本地打开 [`plugins/codex-console/dist/app.html`](plugins/codex-console/dist/app.html)）。

![使用前后对比：散落在多个终端的 Codex 任务，集中到一个 Antigravity 侧栏](img/before-after.png)

## 使用前与使用后的差异

| 常见场景 | 使用前 | 使用后 |
| :--- | :--- | :--- |
| 同时跑多个 Codex 任务 | 窗口和隔离目录到处分散，看不出哪个卡住、哪个跑完 | 全部任务收进同一个侧栏，待审批和卡住的任务自动置顶 |
| 任务跑一半方向偏了 | 只能干等本轮结束，或者直接强杀重来 | 运行中随时切到实时纠偏（`Alt+S`），直接把方向拉回来 |
| 审查并打回局部改动 | 手动看完整差异、复制代码片段回对话框重新解释 | 在改动行上直接写批注，一键打回 Codex 返工或发回主对话 |
| 额度消耗与残留端口 | 报错或端口冲突了才发现额度见底、测试服务没关 | 侧栏常驻 5 小时与每周额度环、上下文占比，一键清理遗留监听端口 |

![操作演示：实时流、额度环、行内差异批注、一键诊断与停止、状态紫猫，最后发回对话](img/demo-walkthrough.gif)

## 界面实景

![深色实时控制台](img/v21-cockpit-dark.png)

![浅色近 7 天总览大盘](img/v21-overview-light.png)

## 60 秒安装上手

### 方式一：发一句话让反重力自动装

直接把下面这句话发给 Google Antigravity：

> 请读取 `https://raw.githubusercontent.com/Koala973/antigravity-lead-codex/main/INSTALL_SKILL.md`，帮我自动安装 Antigravity Lead Codex，并在安装后运行 doctor 体检和 MCP 握手验收。

### 方式二：终端一条命令

需准备启用了 MCP 应用的 Google Antigravity、Node.js `>= 22.5` 与 `npm`，以及 Codex CLI。

**macOS / Linux**

```bash
curl -fsSL https://raw.githubusercontent.com/Koala973/antigravity-lead-codex/main/scripts/install.sh | bash -s -- --console-only
```

**Windows PowerShell**

```powershell
& { $ErrorActionPreference = 'Stop'; $src = Join-Path $env:TEMP ([guid]::NewGuid().ToString()); New-Item -ItemType Directory -Path $src | Out-Null; $archive = Join-Path $src 'source.tar.gz'; irm 'https://github.com/Koala973/antigravity-lead-codex/archive/refs/heads/main.tar.gz' -OutFile $archive; tar.exe -xzf $archive -C $src; if ($LASTEXITCODE -ne 0) { throw 'Could not extract the installer source.' }; & (Join-Path $src 'antigravity-lead-codex-main\scripts\install.ps1') --console-only }
```

装完打开 Antigravity，点右侧栏 **`+`** 选中 **Antigravity Lead Codex** 即可。

<details>
<summary>使用发布压缩包校验安装，或开启多任务并行调度套件</summary>

从 [GitHub Releases](https://github.com/Koala973/antigravity-lead-codex/releases) 下载 `antigravity-lead-codex-v2.2.0.tar.gz` 与 `SHA256SUMS.txt`：

```bash
shasum -a 256 -c SHA256SUMS.txt
tar -xzf antigravity-lead-codex-v2.2.0.tar.gz
cd antigravity-lead-codex-v2.2.0
bash scripts/install.sh --console-only --no-build
```

Windows 下先用 `Get-FileHash -Algorithm SHA256 antigravity-lead-codex-v2.2.0.tar.gz` 核对校验和，解压后执行 `.\scripts\install.ps1 --console-only --no-build`。

如需一并安装隔离工作树调度器 `multi-agent-dispatch` 与路由守卫 `codex-auto-router`，将上述命令中的 `--console-only` 替换为 `--all`（需本机有 Git 与 Python `>= 3.10`）。执行前可先审阅 [Bash 安装脚本](scripts/install.sh) 或 [Windows 安装脚本](scripts/install.ps1)。

</details>

## 核心能力

- **实时纠偏与中途问答**：直连本机 `codex app-server --stdio`，运行中一键切换实时纠偏或排队；遇到需要拍板的问题或命令审批时，侧栏直接弹窗并自动唤醒主对话。
- **逐行批注与安全收尾**：在文件差异里逐行批注、一键打回返工或单文件撤回；受管分支的合并与提交流程带明确二次确认。
- **窄侧栏与 7 天总览**：日常窄侧栏展示进度、上下文占用、缓存命中波动、额度环与工作区残留端口；拉宽窗口自动展开近 7 天趋势、主力模型分布与任务拓扑。
- **无侵入隔离执行**：支持多工作树并行与文件冲突预检，默认策略绝不修改你全局的 `~/.codex/config.toml`；内置中英文切换与只读桌面验证桥接。

## 自检

在仓库目录运行 `bash scripts/doctor.sh`（macOS / Linux）或 `.\scripts\doctor.ps1`（Windows），一键验收本地环境与连接状态。

[变更日志](CHANGELOG.md) · [贡献指南](CONTRIBUTING.md) · [安全说明](SECURITY.md)
