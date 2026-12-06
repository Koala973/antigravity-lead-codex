<p align="center"><img src="img/logo.svg" alt="Antigravity Lead Codex 标志" width="96" /></p>
<h1 align="center">Antigravity Lead Codex</h1>
<p align="center"><a href="README.md">English</a> | <a href="README_ZH.md">简体中文</a></p>
<p align="center">
  <a href="https://github.com/Koala973/antigravity-lead-codex/releases"><img src="https://img.shields.io/badge/release-v2.1.0-7c3aed.svg" alt="Release v2.1.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT 许可证" /></a>
  <a href="https://github.com/Koala973/antigravity-lead-codex/actions/workflows/ci.yml"><img src="https://github.com/Koala973/antigravity-lead-codex/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI：Ubuntu、macOS 和 Windows" /> Ubuntu · macOS · Windows</a>
</p>

**给 Google Antigravity 里的 OpenAI Codex CLI 补上可视化控制台与 Computer Use 桥接。**

*不用再到藏在各处的工作树里翻 `codex exec` 日志。在侧栏里就能实时纠偏、直接审批命令、逐行批注代码差异，并查看近 7 天总览大盘。*

![前后对比：散落在多个终端的 Codex 任务，集中到一个 Antigravity 侧栏](img/before-after.png)

![操作演示：实时流、额度环、内联差异、一键诊断与停止、像素紫猫，最后发送到对话](img/demo-walkthrough.gif)

## v2.1.0 实景界面

![深色实时驾驶舱：双向实时纠偏与排队切换、命令审批卡片、上下文与缓存命中遥测、监听端口与实时计划进度](img/v21-cockpit-dark.png)

![浅色总览大盘：近 7 天 Token 与任务趋势、受管成功率、主力模型分布与主次子代理协作拓扑](img/v21-overview-light.png)

## 60 秒快速上手

### 推荐方式：AI 一句话自动安装（复制发给 Antigravity 即可）

把下面这句话直接发给 **Google Antigravity**（或任意 AI 编程助手）：

> 请读取 `https://raw.githubusercontent.com/Koala973/antigravity-lead-codex/main/INSTALL_SKILL.md`，帮我自动安装 Antigravity Lead Codex，并在安装后运行 doctor 体检和 MCP 握手验收。

### 零门槛离线演示

安装前想先看看界面？直接用浏览器打开本地 [`plugins/codex-console/dist/app.html?demo=1&lang=zh-CN`](plugins/codex-console/dist/app.html?demo=1&lang=zh-CN) 即可体验全部核心视图（支持 `theme=dark` / `tab=overview`）。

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
tar -xzf antigravity-lead-codex-v2.1.0.tar.gz
cd antigravity-lead-codex-v2.1.0
bash scripts/install.sh --console-only --no-build
```

在 Windows 上，先用 `Get-FileHash -Algorithm SHA256 antigravity-lead-codex-v2.1.0.tar.gz` 计算哈希并与 `SHA256SUMS.txt` 核对，再用 `tar.exe -xzf antigravity-lead-codex-v2.1.0.tar.gz` 解压。进入解压后的目录，运行 `.\scripts\install.ps1 --console-only --no-build`。

## 核心亮点

- **官方双向协议实时纠偏、中途问答与自动唤醒**：常驻守护服务直连本机官方 `codex app-server --stdio` 并动态注入 `ask_brain` 提问工具；运行中支持 `Steer（实时纠偏）/ Queue（排队）` 一键切换（`Alt+S`），子任务跑完或发起提问时立刻自动唤醒主对话，同时在侧栏同步展示待答问题与审批卡片，支持人工随时插手覆盖。
- **结构化上下文交接与不重叠并行拆解**：直接通过结构化交接字段（任务标题、背景决策、负责文件范围、共享契约、验收命令）与带关键差异摘要的完成回执同步上下文，不再往业务仓库写入临时传话文件；支持多工作树文件冲突预检与并发推进。
- **差异审查闭环与受门禁保护的收尾**：支持在 Diff 逐行添加行内批注并一键发回对话或打包打回 Codex 返工；支持单文件撤回，以及带显式二次确认弹窗的受管 `agy-worker/*` 分支合并与创建 PR。
- **多任务待处理驾驶舱与孤儿端口清理**：自动按「等待审批/阻塞 → 完结未读 → 运行中」置顶排序，支持 `Alt+]` / `Ctrl+Shift+]` 一键跳转下一个待处理任务、柔和提示音，并可扫描与安全关闭当前工作区遗留的监听端口。
- **窄侧栏极简模式 + 宽屏总览大盘**：窄侧栏配备吸顶进度条、单任务上下文占比与缓存命中/骤降预警、以及 **Fast 极速档 / 对抗审查 / 卡壳救援** 快捷入口；宽屏自动切换总览大盘，呈现近 7 天趋势柱状图、受管成功率、主力模型分布与主次子代理协作拓扑。
- **工作树极速预热与双看门狗**：隔离工作树优先采用写时复制 / 安全软链预热依赖（不污染工作区状态、不误删主仓依赖），内置 80% 软超时预警与无输出空闲超时看门狗，且插件级默认模型与策略绝不修改全局 `~/.codex/config.toml`。
- **额度环与安全自更新**：悬停查看 5 小时/周额度、订阅套餐档位与免费重置券；自动校验远端发布包 SHA-256，存在运行中受管任务时自动推迟热重载。
- **6 态星夜像素紫猫与双语热切换**：随任务实时切换待机、思考、编码、审查、完结欢呼、阻塞 6 种状态；默认英文，可在设置中即时切为简体中文（`zh-CN`）。

## 可选进阶组件

只想用控制台？不需要装其他组件。如果还想用调度和路由，把 `--console-only` 换成 `--all`；工作树调度需要 Git 和 Python `>= 3.10`。

- **`multi-agent-dispatch`**：在隔离的 Git 工作树中运行任务，使用跨平台锁，并在启动前先把运行预留记录写入台账。
- **`codex-auto-router`**：提供大脑与执行端的协作规则，以及用于调度的跨平台 Hook 守卫。
- **[CU Bridge](docs/CU_BRIDGE.md)**：让受管 Codex 任务申请只读 Computer Use 验证，形成回验闭环。主机、调度器、执行端与操作员的角色彼此隔离；凭据按任务发放、短期有效；敏感步骤交给人工；每个调度任务最多自动修复两轮。需要先配置 CU Bridge；它不会向执行端开放浏览器或桌面控制权。

## 文档与验证

从源码检出目录或解压后的 Release 目录运行诊断：macOS/Linux 用 `bash scripts/doctor.sh`，Windows 用 `.\scripts\doctor.ps1`。脚本会检查环境，并对 MCP 连接做冒烟测试。

- [架构](docs/ARCHITECTURE.md) · [能力说明](docs/CAPABILITIES.md) · [CU Bridge](docs/CU_BRIDGE.md) · [诊断指南](docs/DOCTOR.md)
- [变更日志](CHANGELOG.md) · [贡献指南](CONTRIBUTING.md) · [安全说明](SECURITY.md)
