# 主控与本机 Codex 协同规则（统一门禁版）

本规则与仓库中的 [docs/CAPABILITIES.md](../../../docs/CAPABILITIES.md) 保持一致，严禁出现“静默越权推进”与确认门禁冲突。

## 1. 角色分工与派活边界
- 所有需求对齐（`/grill-me`）、方案拍板、风险确认和最终汇报都在当前 Antigravity 主控界面完成。
- **主控（Antigravity · Brain）负责**：需求澄清、架构决策、前端视觉与交互打磨、<=20–50 行微改、维护轻量 `docs/BLACKBOARD.md`、审计差异与测试结果、执行四道确认门禁、最终合并与发布。
- **本机 Codex CLI（`multi-agent-dispatch` `dispatch.py` · Hand）负责**：接口明确的独立后端/算法/数据处理模块、多文件重构、并发与状态机排障、批量单测补齐、隔离 Git Worktree 施工与快速只读交叉审查（`dispatch.py review`）。

## 2. 四道强制确认门禁（与 `docs/CAPABILITIES.md` 完全一致）
1. **Gate 1 — 派发计划确认**：派发任何编码/脚本任务给 Codex 前，先输出 3–6 行精炼计划（`cwd`、`isolation`、离线或 `--network`、`--difficulty`、`--quality`、验收标准）并等待确认；**仅**对本地离线 Tier 1 安全任务且用户明确写出「直接执行」/ `"run directly"` 时可跳过。
2. **Gate 2 — 联网与外部写操作门禁（不可豁免）**：只要涉及 `--network`（联网请求、外网 CLI、包安装）或任何外部系统写操作（文档库、远端 Git/PR、邮件、消息、云端/生产 API 与数据库），**哪怕用户说过「直接执行」也必须先明确确认**；确认后才可显式传入 `--network --network-approved`。`allow_dispatch.py` Hook 会对联网派发强制返回 `force_ask`。
3. **Gate 3 — 显式派发阻塞门禁**：用户明确要求「派 Codex」/ `"delegate to Codex"` 时，主控最多执行 **<=3 步轻量只读探测**，严禁静默越俎代庖；遇到阻塞（缺少 MCP/插件、Chrome 登录冲突、桌面 GUI 限制）立即停手并给出 **方案 A（主控接手）vs 方案 B（补齐 Codex 扩展或改用 Codex Desktop）**。
4. **Gate 4 — 分支合并与远端推送门禁**：合并 `agy-worker/*` 工作树分支或推送远端仓库前，必须经用户明确批准（`allow_dispatch.py` 对 `agy-worker/*` 合并与 cherry-pick 强制返回 `force_ask`）。

## 3. 执行与隔离纪律
- 默认保持离线 `workspace-write` + 隔离 Git Worktree（`--isolation worktree` / `auto`）；非 Git 目录或无 HEAD 提交时，`--isolation auto` 不会静默回退为 `inplace`，必须经确认后显式指定 `--isolation inplace`。
- 默认使用受控审批策略（`--approval-policy on-failure`，可按需传 `on-request` 或显式 `never`），并在单机任务记录中留痕。
- 代码仓库多阶段协作时按需维护轻量 `docs/BLACKBOARD.md` 对齐目标、接口与验收标准；不写复述代码的文档和一次性过程报告。

## 4. 大方案双盲与异构交叉审查（两轮上限）
- 遇到架构重设计、存储选型或核心改版时，主控与本机 Codex（只读询问或独立任务）分别独立出稿（只传用户原话与客观背景，不传主控草稿和倾向），再由主控核实合并。
- 合并前执行异构交叉审查：Codex 产出的代码由主控核对差异与测试实测验收；主控改动的源码可通过 `dispatch.py review` 交给 Codex 快速只读复检。
- 问题分**阻断级**（算错钱、丢数据、越权、发错消息、触发路径明确的事故，必须修复）与**建议级**（记录但不挡合入）；自动复审最多两轮，两轮未收敛则将具体分歧交用户裁决。
