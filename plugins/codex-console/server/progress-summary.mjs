import { currentLocale, localeMessage } from '../shared/server-messages.mjs';
import { plainText, short, withoutCodeBlocks, unwrapStructuredReply } from '../shared/server-progress-text.mjs';
import { isActionTitle, isPlanText, meaningful, summarizeChineseForEnglish, summarizeEnglishToChinese } from '../shared/server-progress-rules.mjs';

export { unwrapStructuredReply, summarizeEnglishToChinese };

// All inputs come from one thread. Rollout order, rather than wall-clock time,
// also works for older items that have no timestamp.
const STATUS = new Map([
  ['running', ['In progress', 'info']], ['goal_active', ['In progress', 'info']],
  ['blocked', ['Blocked', 'warning']], ['limited', ['Quota limited', 'danger']],
  ['failed', ['Failed', 'danger']], ['paused', ['Paused', 'muted']],
  ['exec_done', ['Completed', 'success']], ['complete', ['Completed', 'success']],
  ['completed', ['Completed', 'success']], ['stopped', ['Stopped', 'muted']], ['interrupted', ['Interrupted', 'muted']], ['settled', ['Settled', 'muted']], ['archived', ['Archived', 'muted']],
]);
const TRACES = new Set(['reasoning', 'commandExecution', 'mcpToolCall', 'webSearch', 'fileChange']);
function compareItems(a, b) {
  if (a.ordinal != null && b.ordinal != null) return a.ordinal - b.ordinal;
  return (a.createdAtMs || 0) - (b.createdAtMs || 0);
}

export function summarizeProgress(text, { locale = currentLocale(), type = 'agentMessage', live = false } = {}) {
  if (locale === 'zh-CN') return summarizeEnglishToChinese(text, { type, live });
  const clean = plainText(text);
  if (!clean) return '';
  const first = clean.split('\n')[0];
  if (type === 'fileChange') return short(clean.split('\n').join(', '), 140);
  if (type === 'mcpToolCall' || type === 'commandExecution' || type === 'webSearch') return short(first, 140);
  const translated = summarizeChineseForEnglish(clean);
  if (translated) return translated;
  const clauses = clean.split(/(?<=[.!?])\s+|(?<=[。！？])|\n+/).map(line => line.trim()).filter(Boolean);
  // Keep outcomes and filenames even when the initial update is long.
  const evidence = clauses.slice(1).filter(line =>
    /\b(?:tests?|build|passed|failed|skipped)\b|\b[\w-]+\.(?:[cm]?[jt]sx?|py|css|md|rs|go)\b/i.test(line));
  return short([short(clauses[0] || clean, evidence.length ? 75 : 140), ...evidence].join(' '), 180);
}

function planEntries(text) {
  const boxes = [];
  const numbered = [];
  for (const line of withoutCodeBlocks(unwrapStructuredReply(text)).split('\n')) {
    const box = line.match(/^\s*(?:[-*+]\s+)?\[([ xX])\]\s+(.+)/);
    const item = line.match(/^\s*(?:#{1,6}\s+)?(?:step\s+)?\d+\s*(?:[.)]\s+|[:：、]\s*)(.+)/i);
    if (box) boxes.push({ title: plainText(box[2]), checked: box[1].toLowerCase() === 'x' });
    else if (item) numbered.push({ title: plainText(item[1]) });
  }
  return (boxes.length ? boxes : numbered).filter(step => step.title).slice(0, 8);
}

function latestPlan(items) {
  const explicit = items.findLast(item => item.type === 'plan');
  const candidates = [explicit, ...items.filter(item => item.type === 'agentMessage').reverse()];
  for (const item of candidates) {
    if (!item) continue;
    const entries = planEntries(item.text);
    if (entries.length < 2) continue;
    // Ordinary answers can number names, examples or alternatives. A list in
    // prose needs an explicit step marker or actionable titles to be a plan.
    if (item.type === 'plan' || entries[0].checked !== undefined ||
        isPlanText(item.text) || entries.filter(({ title }) => isActionTitle(title)).length >= 2) {
      return { item, entries };
    }
  }
  return null;
}

function agentUpdates(items, locale) {
  // Identify milestones by the original record. Translations may shorten two
  // different updates to the same title or only recognize part of an update.
  const distinct = new Set();
  for (const item of items) {
    if (item.type !== 'agentMessage') continue;
    const text = plainText(item.text);
    if (!meaningful(text)) continue;
    distinct.delete(text);
    distinct.add(text);
  }
  return [...distinct].map(text => {
    const summary = summarizeProgress(text, { locale });
    const title = summary === localeMessage(locale, 'Codex replied') ? text : summary;
    return short(title.replace(/[。！？.!?]$/, ''), locale === 'zh-CN' ? 34 : 96);
  });
}

function planSteps(plan, items, turns, running, completed, failed, locale) {
  const maxLen = locale === 'zh-CN' ? 44 : 100;
  const entries = plan.entries.map(entry => ({ ...entry, title: short(entry.title, maxLen) }));
  if (entries[0].checked !== undefined) {
    const active = running ? entries.findIndex(entry => !entry.checked) : -1;
    return entries.map(({ title, checked }, i) => ({ title, status: checked ? 'done' : i === active ? 'in_progress' : 'pending' }));
  }
  if (completed) return entries.map(({ title }) => ({ title, status: 'done' }));
  // Only activity after this plan is evidence. A first update starts a step.
  // A completed turn and its commentary can describe the same milestone.
  const sincePlan = items.slice(items.indexOf(plan.item) + 1);
  const commentary = agentUpdates(sincePlan.filter(item => item.phase === 'commentary'), locale);
  const turnIds = new Set([plan.item.turnId, ...sincePlan.map(item => item.turnId)]);
  const finished = turns.filter(turn => turn.status === 'completed' && turnIds.has(turn.turn_id)).length;
  const done = Math.min(entries.length - 1, Math.max(0, commentary.length - 1, finished));
  return entries.map(({ title }, i) => {
    let status = 'pending';
    if (i < done) status = 'done';
    else if (i === done && (running || failed)) status = failed ? 'failed' : 'in_progress';
    return { title, status };
  });
}

export function buildThreadProgress({ task, items = [], subAgentItems = [], turns = [], latestError = null, locale = currentLocale() }) {
  const statusCode = task.status?.code || 'idle';
  const [statusLabel, defaultTone] = STATUS.get(statusCode) || ['Ready', 'muted'];
  const running = statusCode === 'running' || statusCode === 'goal_active';
  const completed = ['exec_done', 'complete', 'completed'].includes(statusCode);
  const failed = statusCode === 'failed' || statusCode === 'limited';
  const ordered = [...items].sort(compareItems);
  const agents = [...subAgentItems].sort(compareItems);
  const plan = latestPlan(ordered);
  let source = 'summary';
  let steps = [];
  if (plan) {
    source = 'plan';
    steps = planSteps(plan, ordered, turns, running, completed, failed, locale);
  } else {
    const updates = agentUpdates(ordered, locale).slice(-6);
    if (updates.length >= 2) {
      source = 'commentary';
      const lastStatus = completed ? 'done' : failed ? 'failed' : running ? 'in_progress' : 'pending';
      steps = updates.map((title, i) => ({ title, status: i < updates.length - 1 ? 'done' : lastStatus }));
    } else {
      const ownPath = task.agentPath || null;
      const latest = new Map();
      for (const agent of agents) {
        const ap = agent.agentPath || '';
        if (ap === '/root') continue;
        if (task.isSubagent) {
          if (!ownPath || !ap || ap === ownPath || !ap.startsWith(ownPath + '/')) continue;
        }
        const key = agent.agentThreadId || ap;
        if (key) latest.set(key, agent);
      }
      if (latest.size >= 2) {
        source = 'subagents';
        steps = [...latest.values()].map(agent => ({
          title: short(agent.agentNickname || agent.agentPath || agent.agentThreadId, 34),
          status: agent.kind === 'completed' ? 'done' : agent.kind === 'failed' ? 'failed' : 'in_progress',
        }));
      }
    }
  }

  const latestMessage = ordered.findLast(item => item.type === 'agentMessage' && meaningful(plainText(item.text)));
  const trace = ordered.findLast(item => TRACES.has(item.type) && item.text?.trim());
  const newest = ordered.at(-1);
  const live = running && trace && trace === newest && (!agents.length || compareItems(trace, agents.at(-1)) > 0);
  const currentAction = live ? summarizeProgress(trace.text, { locale, type: trace.type, live: true }) : null;
  const messageSummary = summarizeProgress(latestMessage?.text || task.summary || '', { locale });
  const errorSummary = failed && latestError?.message
    ? short(plainText(latestError.message), locale === 'zh-CN' ? 88 : 160)
    : '';
  const summary = (statusCode === 'limited' && errorSummary) || messageSummary || errorSummary || currentAction ||
    (trace && summarizeProgress(trace.text, { locale, type: trace.type })) ||
    (steps.length ? localeMessage(locale, source === 'subagents' ? '{0} subagent tasks' : '{0} plan steps', steps.length)
      : localeMessage(locale, 'No progress recorded'));
  return {
    statusCode,
    statusLabel: task.status?.reason && task.status.label ? task.status.label : localeMessage(locale, statusLabel),
    statusDetail: task.status?.detail || '',
    statusTone: task.status?.tone || defaultTone, summary, currentAction,
    steps, completedSteps: steps.filter(step => step.status === 'done').length, totalSteps: steps.length, source,
    updatedAtMs: Math.max(task.updatedAtMs || 0, ...ordered.map(item => item.createdAtMs || 0), ...agents.map(item => item.createdAtMs || 0)),
  };
}
