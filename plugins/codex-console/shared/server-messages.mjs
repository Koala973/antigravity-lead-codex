import { AsyncLocalStorage } from 'node:async_hooks';
import { DEFAULT_LOCALE, normalizeLocale, translate } from './i18n.mjs';
import serverZh from './server-zh.mjs';

const zh = {
  ...serverZh,
  'Invalid managed task ID.': '受管任务 ID 无效。',
  'Message cannot be empty.': '消息内容不能为空。',
  'Network access requires explicit confirmation (networkApproved: true).': '联网需要明确确认（networkApproved: true）。',
  'This message was sent in the last 60 seconds (operation {0}). Select Resend to send it again.': '60 秒内已发送相同消息（操作 {0}）。如需再次发送，请选择重发。',
  'A linked dispatch task ID is required to resume.': '续跑需要已关联的调度任务 ID。',
  'Codex dispatch script not found.': '未找到 Codex 调度脚本。',
  'Unknown message mode: {0}': '未知消息模式：{0}',
  'Message queued and wake requested.': '消息已入队并请求唤醒。',
  'Task instructions cannot be empty.': '任务指令不能为空。',
  'Invalid approval policy: {0}': '无效审批策略：{0}',
  'Failed to parse the structured result ({0}): {1}': '结构化结果解析失败（{0}）：{1}',
  'Failed to save change binding: {0}': '保存变更绑定失败：{0}',
  'Working directory is missing or was cleaned.': '工作目录不存在或已清理。',
  'Not a Git repository.': '此目录不是 Git 仓库。',
  'Review workspace changes.': '审查工作区变更',
  'The path is outside the registered workspace or is unsafe.': '路径超出登记工作区或无法安全访问。',
  'Could not inspect the registered Git workspace.': '无法检查登记的 Git 工作区。',
  'A full registered thread or task ID is required.': '请提供完整且已登记的会话或任务 ID。',
  'File contents omitted.': '已省略文件内容。',
  'File exceeds the preview limit.': '文件超过预览大小限制。',
  'Binary file.': '二进制文件。',
  'Stop the active task before cleaning its worktree.': '请先停止正在运行的任务，再清理工作树。',
  'The worktree contains local files or changes.': '工作树包含本地文件或变更。',
  'Workspace diff': '工作区差异',
  'Stop managed operation': '停止受管操作',
  'This runner does not own the active process.': '当前运行器未托管此活动进程。',
  'Clean managed worktree': '清理受管工作树',
  'Task events': '任务事件',
  'Diagnostics bundle': '诊断包',
  'Adversarial review of workspace changes.': '对工作区变更发起对抗式审查',
  'Rescue stalled task.': '发起卡壳救援任务',
  'Updated to v{0}. Deferred reload while {1} active task(s) are running.': '已更新到 v{0}。当前有 {1} 个受管任务正在运行，已推迟热重载，待任务结束后重启生效。',
  'Revert file changes': '撤回单文件变更',
  'Merge managed branch': '合并受管分支',
  'Create Pull Request': '创建 Pull Request',
  'List listening ports': '扫描工作区监听端口',
  'Stop port process': '关闭端口占用进程',
  'Steer active Codex turn': '运行中实时纠偏',
  'Respond to Codex approval': '响应 Codex 审批请求',
  'Start interactive Codex session': '启动双向交互会话',
  'File revert requires explicit confirmation (confirmRevert: true).': '撤回单文件改动需要显式二次确认（confirmRevert: true）。',
  'Merging a managed branch requires explicit confirmation (confirmMerge: true).': '合并受管分支需要显式二次确认（confirmMerge: true）。',
  'Creating a pull request pushes the branch and requires explicit confirmation (confirmPushPr: true).': '创建 PR 会推送分支到远端，需要显式二次确认（confirmPushPr: true）。',
  'Invalid file path for revert.': '撤回目标文件路径无效。',
  'Cannot revert a file outside the registered workspace.': '不能撤回登记工作区以外的文件。',
  'Reverted {0}.': '已撤回文件 {0}。',
  'Main repository has uncommitted changes; commit or stash before merging.': '主仓库存在未提交改动，请先提交或暂存后再合并。',
  'Merged {0} into {1}.': '已将分支 {0} 合并到 {1}。',
  'GitHub CLI (gh) is not installed or not authenticated.': '未检测到已登录的 GitHub CLI（gh）。',
  'Created Pull Request: {0}': '已创建 Pull Request：{0}',
  'No active bidirectional app-server session for {0}.': '会话 {0} 当前未连接双向 app-server 控制通道。',
  'No pending approval request matches ID {0}.': '未找到编号为 {0} 的待处理审批请求。',
  'Sent steer instruction to active turn.': '已向运行中轮次发送实时纠偏指令。',
  'Submitted approval decision ({0}).': '已提交审批决定（{0}）。',
  'Stopping a port process requires explicit confirmation (confirmStop: true).': '关闭端口占用进程需要显式确认（confirmStop: true）。',
  'Process {0} does not belong to the registered workspace.': '进程 {0} 不属于当前登记的工作区，已拒绝关闭。',
  'Stopped port process {0}.': '已关闭端口占用进程 {0}。',
  'Waiting for Brain': '待答复',
};

const requestLocale = new AsyncLocalStorage();

export function currentLocale() {
  return requestLocale.getStore() ?? DEFAULT_LOCALE;
}

export function withLocale(locale, handler) {
  return requestLocale.run(normalizeLocale(locale), handler);
}

export function localeMessage(locale, english, ...values) {
  const parameters = values.length ? values : undefined;
  if (locale === 'zh-CN' && Object.hasOwn(zh, english)) {
    return translate(DEFAULT_LOCALE, zh[english], parameters);
  }
  return translate(normalizeLocale(locale), english, parameters);
}

export function msg(english, ...values) {
  return localeMessage(currentLocale(), english, ...values);
}

export function consoleError(code, english, ...values) {
  const error = new Error(localeMessage('en', english, ...values));
  error.code = code;
  error.displayMessage = msg(english, ...values);
  return error;
}

export const DIAGNOSE_BLOCKER_PROMPT =
  'Using the full context and current goal, report the blocker, completed and remaining work, ' +
  'and the smallest next decision or action needed from the user or coordinator in 3–5 bullets. ' +
  'Stay read-only. Do not modify files or perform writes.';

export const ADVERSARIAL_REVIEW_PROMPT =
  'Run a strict adversarial review of the current changes. Challenge architectural assumptions, ' +
  'edge cases, race conditions, security and path boundaries, error handling, and missing tests. ' +
  'List actionable findings grouped by severity with exact file paths and concrete fixes. ' +
  'Do not pad with praise. Stay strictly read-only.';

export const RESCUE_PROMPT =
  'Rescue a stalled engineering task: reproduce the exact failure first, isolate the root cause ' +
  'using minimal targeted edits, verify with the relevant test/build commands, and summarize ' +
  'root cause, fix, and remaining risks concisely.';

export const RESCUE_PLAN_PROMPT =
  'Analyze why this task is stalled and produce a concrete minimal step-by-step rescue plan: ' +
  'exact reproduction command, root cause hypothesis, minimal file changes, and verification steps. ' +
  'Stay strictly read-only without modifying files.';
