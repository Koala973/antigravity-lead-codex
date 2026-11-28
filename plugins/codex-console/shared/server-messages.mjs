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
