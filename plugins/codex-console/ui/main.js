import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import { renderPixelCat } from './cat-pet.js';
import { diffKey, selectedPatch, splitPatch } from './diff.js';
import { DEFAULT_LOCALE, normalizeLocale, translate } from '../shared/i18n.mjs';
import { parseReleaseNotes } from '../shared/release-notes.mjs';
import { version as APP_VERSION } from '../package.json';

const app = new App({ name: 'Antigravity Lead Codex', version: APP_VERSION }, {});
const SLEEP_IDLE_MS = 12 * 60 * 1000;
const TRACE_LABELS = new Map([
  ['reasoning', 'Reasoning'], ['commandExecution', 'Command'], ['mcpToolCall', 'Tool'],
  ['webSearch', 'Search'], ['fileChange', 'File'],
]);
const DEFAULT_UI_PREFS = Object.freeze({
  uiStyle: 'minimal', catEnabled: true, catLinkTaskStatus: false,
  progressCardEnabled: true, traceDisplayMode: 'grouped', locale: DEFAULT_LOCALE,
  autoCheckUpdates: true,
});
document.documentElement.dataset.uiStyle = DEFAULT_UI_PREFS.uiStyle;

const MODE_TIPS = {
  queue: 'Queue with codex queue to wake the session. Use Resume if the CLI has exited.',
  resume: 'Resume this session with codex exec resume and collect the result in the background.',
  dispatch_resume: 'Resume this managed subagent in its worktree with dispatch.py.',
  readonly: 'Ask a read-only question in an ephemeral fork with codex exec fork --ephemeral.',
};

const ICON_HIDE = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="12" height="3" rx="1"/><path d="M3.5 6v6.5A1.5 1.5 0 0 0 5 14h6a1.5 1.5 0 0 0 1.5-1.5V6"/><path d="M6.5 9.5h3"/></svg>`;
const ICON_RESTORE = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8a5 5 0 1 1 1.5 3.6"/><path d="M3 4.5V8h3.5"/></svg>`;
const ICON_MORE = `<svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3.2" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="12.8" cy="8" r="1.25"/></svg>`;
const ICON_SETTLE = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.8"/><path d="M5.4 8.2l1.8 1.8 3.5-3.8"/></svg>`;
const ICON_RENAME = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.2 2.8a1.7 1.7 0 0 1 2.4 2.4L6.2 12.6 3 13.4l.8-3.2 7.4-7.4Z"/></svg>`;
const ICON_COPY = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.4"/><path d="M10.5 5.5V4a1.4 1.4 0 0 0-1.4-1.4H4A1.4 1.4 0 0 0 2.6 4v5.1A1.4 1.4 0 0 0 4 10.5h1.5"/></svg>`;

const state = {
  connected: false,
  capabilities: {},
  stats: {
    loadedThreads: 0,
    visibleThreads: 0,
    agyCount: 0,
    runningCount: 0,
    goalBlockedCount: 0,
    managedCount: 0,
    collabCount: 0,
    runningOpsCount: 0,
  },
  tasks: [],
  managedAgents: [],
  bindings: [],
  quota: null,
  refreshingQuota: false,
  runtime: {},
  health: null,
  codexEnv: null,
  uiPrefs: DEFAULT_UI_PREFS,
  updateInfo: null,
  checkingUpdate: false,
  applyingUpdate: false,
  updateError: '',
  updateNotesOpen: false,
  autoUpdateCheckedSession: false,
  savingPrefs: false,
  prefsRevision: 0,
  detailRequest: 0,
  diffs: new Map(),
  liveEvents: new Map(),
  taskActions: new Set(),
  pendingCleanup: null,
  exportingDiagnostics: false,
  diagnostics: null,
  disposed: false,
  opPollTimers: new Map(),

  activeTab: 'tasks',
  detailSubTab: 'history',     // history | ops | git
  historyNewestFirst: true,
  progressExpandedByThread: new Map(),
  openTraceGroups: new Set(),
  openTraceRows: new Set(),
  openFinishedLogs: new Set(),
  showDesktopTasks: null,
  showHiddenDrawer: false,

  selectedThreadId: null,
  selectedAgentId: null,
  selectedBindingId: null,
  selectedDetail: null,

  loadingSnapshot: false,
  sendingMessage: false,
  searchByTab: { tasks: '', subagents: '', collab: '' },
  composerDrafts: new Map(),
  composerMode: 'queue',
  allowDuplicate: false,

  catReaction: null,
  catClickStreak: 0,
  lastCatClickMs: 0,
  catAnimSeq: 0,
  catReactionTimer: null,
  catPaceTime: 0,
  catPaceMode: null,
  catFreezeLeft: null,
  catFreezeFlip: 1,
  lastCatWakeMs: 0,
  openedAtMs: Date.now(),

  modal: null,
  renameThreadId: null,
  openMenu: null,
  toast: null,
  toastTimer: null,
  autoRefreshTimer: null,
  liveRefreshTimer: null,
  lastPollMs: 12_000,
};

// ---------------- Formatters ----------------

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function t(english, values) {
  return translate(state.uiPrefs.locale, english, values);
}

const statuses = new Map([
  ['running', 'Running'], ['goal_active', 'Goal in progress'], ['blocked', 'Blocked'],
  ['limited', 'Quota limited'], ['paused', 'Paused'], ['complete', 'Completed'],
  ['completed', 'Completed'], ['exec_done', 'Completed'], ['archived', 'Archived'],
  ['failed', 'Failed'], ['timed_out', 'Timed out'], ['partial', 'Partially completed'],
  ['cleaned', 'Cleaned'], ['partial_cleaned', 'Partially cleaned'], ['stopped', 'Stopped'],
  ['interrupted', 'Interrupted'], ['settled', 'Settled'], ['cancelled', 'Cancelled'], ['idle', 'Ready'], ['active', 'Active'],
  ['reviewing', 'Reviewing'], ['parse_error', 'Parse error'], ['unknown', 'Unknown'],
  ['queued', 'Queued'], ['pending', 'Pending'], ['success', 'Succeeded'],
]);

function currentSearchQuery() {
  return state.searchByTab[state.activeTab] || '';
}

function setSearchQuery(value) {
  state.searchByTab[state.activeTab] = value;
}

function currentComposerText(threadId = state.selectedThreadId) {
  return threadId ? state.composerDrafts.get(threadId) || '' : '';
}

function setComposerText(value, threadId = state.selectedThreadId) {
  if (!threadId) return;
  if (value) state.composerDrafts.set(threadId, value);
  else state.composerDrafts.delete(threadId);
}

function statusLabel(code, fallback = code) {
  return statuses.has(code) ? t(statuses.get(code)) : fallback;
}

function ownerLabel(owner) {
  return owner === 'shared' ? t('Shared') : owner === 'codex' ? 'Codex' : owner === 'antigravity' ? 'Antigravity' : owner;
}

function timeValue(value) {
  return typeof value === 'string' && !/^\d+$/.test(value) ? Date.parse(value) : Number(value);
}

const dateFormats = new Map();
function localeFormats() {
  const locale = state.uiPrefs.locale;
  if (!dateFormats.has(locale)) {
    dateFormats.set(locale, {
      relative: new Intl.RelativeTimeFormat(locale, { style: 'short' }),
      clock: new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }),
      reset: new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }),
    });
  }
  return dateFormats.get(locale);
}

function relTime(ms) {
  const timestamp = timeValue(ms);
  if (!timestamp || !Number.isFinite(timestamp)) return '';
  const sec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (sec < 60) return t('Just now');
  const [unit, seconds] = sec < 3600 ? ['minute', 60] : sec < 86400 ? ['hour', 3600] : ['day', 86400];
  return localeFormats().relative.format(-Math.floor(sec / seconds), unit);
}

function clockTime(ms) {
  const timestamp = timeValue(ms);
  return timestamp && Number.isFinite(timestamp) ? localeFormats().clock.format(timestamp) : '';
}

function fmtTokens(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M tok`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k tok`;
  return num > 0 ? `${num} tok` : '';
}

function fmtDuration(sec) {
  const s = Number(sec || 0);
  if (s <= 0) return '';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

function dotClass(code) {
  if (code === 'running' || code === 'goal_active') return 'running';
  if (code === 'blocked' || code === 'limited') return 'blocked';
  if (code === 'failed' || code === 'timed_out') return 'failed';
  if (code === 'exec_done' || code === 'complete' || code === 'completed') return 'done';
  return '';
}

function quotaTone(rem) {
  if (typeof rem !== 'number') return 'muted';
  if (rem <= 20) return 'danger';
  if (rem <= 50) return 'warn';
  return 'healthy';
}

function fmtReset(ms) {
  const timestamp = timeValue(ms);
  if (!timestamp || !Number.isFinite(timestamp)) return '';
  const date = localeFormats().reset.format(timestamp);
  const minutes = Math.ceil((timestamp - Date.now()) / 60_000);
  if (minutes <= 0) return date;
  const [unit, amount] = minutes < 60 ? ['minute', minutes]
    : minutes < 1440 ? ['hour', Math.floor(minutes / 60)] : ['day', Math.floor(minutes / 1440)];
  return `${localeFormats().relative.format(amount, unit)} · ${date}`;
}

function quotaWindowLabel(window) {
  const minutes = window.windowMinutes;
  if (!minutes) return t('Rate limit');
  if (minutes === 10080) return t('Weekly quota');
  if (minutes >= 1440) return t('{count}-day quota', { count: Math.round(minutes / 1440) });
  return t('{count}-hour quota', { count: Math.max(1, Math.round(minutes / 60)) });
}

function renderMd(text) {
  if (!text) return '';
  const lines = String(text).split('\n');
  let html = '';
  let inList = false;
  let inCode = false;
  let codeBuf = [];
  const flush = () => {
    if (inList) {
      html += '</ul>';
      inList = false;
    }
  };
  const formatTextSegment = (segment) => {
    const parts = [];
    const linkRe = /\[([^\]\n]+)\]\(([^)\s]+)\)/g;
    let last = 0;
    let m;
    while ((m = linkRe.exec(segment)) !== null) {
      if (m.index > last) {
        parts.push(esc(segment.slice(last, m.index)).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>'));
      }
      const label = esc(m[1]).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      const rawTarget = m[2];
      if (rawTarget.startsWith('/') || rawTarget.startsWith('file://') || /^[A-Za-z]:[\\/]/.test(rawTarget)) {
        const cleanPath = rawTarget.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '');
        parts.push(`<button type="button" class="md-link" data-open-file="${esc(cleanPath)}" title="${esc(rawTarget)}">${label}</button>`);
      } else if (/^https?:\/\//i.test(rawTarget)) {
        parts.push(`<button type="button" class="md-link" data-open-url="${esc(rawTarget)}" title="${esc(rawTarget)}">${label}</button>`);
      } else {
        parts.push(`<span>${label}</span>`);
      }
      last = m.index + m[0].length;
    }
    if (last < segment.length) {
      parts.push(esc(segment.slice(last)).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>'));
    }
    return parts.join('');
  };
  const inline = (s) => {
    const parts = [];
    const codeRe = /`([^`]+)`/g;
    let last = 0;
    let m;
    while ((m = codeRe.exec(s)) !== null) {
      if (m.index > last) parts.push(formatTextSegment(s.slice(last, m.index)));
      parts.push(`<code>${esc(m[1])}</code>`);
      last = m.index + m[0].length;
    }
    if (last < s.length) parts.push(formatTextSegment(s.slice(last)));
    return parts.join('');
  };

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      flush();
      if (!inCode) {
        inCode = true;
        codeBuf = [];
      } else {
        inCode = false;
        html += `<pre>${esc(codeBuf.join('\n'))}</pre>`;
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(line);
      continue;
    }
    const t = line.trim();
    if (!t) {
      flush();
      continue;
    }
    const lm = t.match(/^[-*•]\s+(.*)$/) || t.match(/^\d+[.)]\s+(.*)$/);
    if (lm) {
      if (!inList) {
        html += '<ul>';
        inList = true;
      }
      html += `<li>${inline(lm[1])}</li>`;
      continue;
    }
    flush();
    if (t.startsWith('### ')) html += `<p><strong>${inline(t.slice(4))}</strong></p>`;
    else if (t.startsWith('## ')) html += `<p><strong>${inline(t.slice(3))}</strong></p>`;
    else html += `<p>${inline(t)}</p>`;
  }
  flush();
  if (inCode && codeBuf.length) html += `<pre>${esc(codeBuf.join('\n'))}</pre>`;
  return html;
}

function oneLineClean(text) {
  return String(text || '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function showToast(text, kind = 'ok') {
  if (state.disposed) return;
  state.toast = { text, kind };
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    state.toast = null;
    render();
  }, 2600);
  render();
}

// ---------------- Server RPC ----------------

async function callTool(name, args = {}) {
  if (state.disposed) throw new Error('Console view is closed');
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) {
    const payload = res.structuredContent;
    const code = payload?.code || payload?.errorCode || payload?.error?.code;
    const localizedMessage = typeof payload?.message === 'string' ? payload.message : '';
    const englishMessage = typeof payload?.error === 'string' ? payload.error
      : typeof payload?.error?.message === 'string' ? payload.error.message : '';
    const contentMessage = res.content?.find(part => part?.type === 'text' && typeof part.text === 'string')?.text || '';
    const error = new Error(localizedMessage || t(englishMessage || contentMessage || code || name));
    error.code = code;
    throw error;
  }
  return res?.structuredContent ?? {};
}

async function refreshSnapshot({ silent = false } = {}) {
  if (state.disposed || state.loadingSnapshot) return;
  state.loadingSnapshot = true;
  const prefsRevision = state.prefsRevision;
  if (!silent) render();
  try {
    const data = await callTool('console_snapshot', { limit: 180 });
    state.connected = Boolean(data.connected);
    state.health = data.health || null;
    state.stats = data.stats || state.stats;
    state.tasks = data.tasks || [];
    state.managedAgents = data.managedAgents || [];
    state.bindings = data.bindings || [];
    state.runtime = data.runtime || {};
    state.codexEnv = data.codexEnv || null;
    if (data.uiPrefs && !state.savingPrefs && prefsRevision === state.prefsRevision) {
      state.uiPrefs = { ...DEFAULT_UI_PREFS, ...data.uiPrefs, locale: normalizeLocale(data.uiPrefs.locale) };
    }
    if (data.updateInfo && !state.applyingUpdate) {
      state.updateInfo = data.updateInfo;
    }
    if (state.stats.runningCount || state.stats.runningOpsCount || state.stats.goalBlockedCount) {
      state.lastCatWakeMs = Date.now();
    }
    if (data.quota) state.quota = data.quota;

    if (
      data.updateInfo?.autoCheckDue &&
      state.uiPrefs.autoCheckUpdates &&
      !state.autoUpdateCheckedSession &&
      !state.checkingUpdate &&
      !state.applyingUpdate
    ) {
      state.autoUpdateCheckedSession = true;
      void checkPluginUpdates({ force: false, silent: true });
    }

    if (state.selectedThreadId && !state.tasks.some((t) => t.id === state.selectedThreadId)) {
      const redirected = state.tasks.find((t) => t.dispatchTask?.taskId === state.selectedThreadId);
      if (redirected) state.selectedThreadId = redirected.id;
    }
    if (!state.selectedThreadId && state.tasks.length) {
      const visible = state.tasks.filter((t) => !t.isSubagent && !t.hidden);
      const pick =
        visible.find((t) => t.isAgyDispatched && t.status.code === 'running') ||
        visible.find((t) => t.pinned) ||
        visible.find((t) => t.isAgyDispatched) ||
        visible[0];
      state.selectedThreadId = pick?.id || null;
    }
    if (!state.selectedAgentId && state.managedAgents.length) {
      state.selectedAgentId = state.managedAgents[0].id;
    }
    if (!state.selectedBindingId && state.bindings.length) {
      state.selectedBindingId = state.bindings[0].id;
    }
    if (state.selectedThreadId) {
      await loadThreadDetail(state.selectedThreadId, { silent: true });
    }
    scheduleAutoRefresh();
    void refreshLiveEvents();
  } catch (err) {
    if (!silent) showToast(err.message, 'error');
  } finally {
    state.loadingSnapshot = false;
    render();
  }
}

async function saveUiPrefs(patch, reset = false) {
  if (state.savingPrefs) return;
  const previous = state.uiPrefs;
  state.prefsRevision++;
  state.savingPrefs = true;
  state.uiPrefs = reset ? DEFAULT_UI_PREFS : { ...previous, ...patch };
  render();
  try {
    const args = reset ? { action: 'reset' } : { action: 'save', prefs: patch };
    const { uiPrefs } = await callTool('console_ui_prefs', args);
    state.uiPrefs = { ...state.uiPrefs, ...uiPrefs, locale: normalizeLocale(uiPrefs?.locale ?? state.uiPrefs.locale) };
    if (previous.locale !== state.uiPrefs.locale) {
      await refreshSnapshot({ silent: true });
    }
  } catch (err) {
    state.uiPrefs = previous;
    showToast(err.message, 'error');
  } finally {
    state.prefsRevision++;
    state.savingPrefs = false;
    render();
  }
}

async function refreshQuotaLive({ silent = false } = {}) {
  if (state.refreshingQuota) return;
  state.refreshingQuota = true;
  if (!silent) render();
  try {
    const res = await callTool('console_refresh_quota', {});
    if (res?.quota) state.quota = res.quota;
    if (!silent && state.quota?.available) {
      showToast(t('Quota synced · {percent}% remaining', { percent: Math.round(state.quota.bottleneck.remainingPercent) }));
    }
  } catch (err) {
    if (!silent) showToast(err.message, 'error');
  } finally {
    state.refreshingQuota = false;
    render();
  }
}

async function checkPluginUpdates({ force = true, silent = false } = {}) {
  if (state.disposed || state.checkingUpdate || state.applyingUpdate) return;
  state.checkingUpdate = true;
  if (!silent) state.updateError = '';
  render();
  try {
    const res = await callTool('console_check_update', { force });
    if (res?.updateInfo) state.updateInfo = res.updateInfo;
    state.updateError = '';
    if (!silent) {
      if (state.updateInfo?.restartRequired) {
        showToast(t('Update installed — restart the plugin service'));
      } else if (state.updateInfo?.hasUpdate) {
        showToast(t('New version v{version} available', { version: state.updateInfo.latestVersion }));
      } else {
        showToast(t('Already on the latest version'));
      }
    }
  } catch (err) {
    if (!silent) {
      state.updateError = err.message;
      showToast(err.message, 'error');
    }
  } finally {
    state.checkingUpdate = false;
    render();
  }
}

async function applyPluginUpdate() {
  if (state.disposed || state.applyingUpdate || state.checkingUpdate) return;
  state.applyingUpdate = true;
  state.updateError = '';
  render();
  try {
    const res = await callTool('console_apply_update', {});
    if (res?.updateInfo) state.updateInfo = res.updateInfo;
    state.updateError = '';
    if (res?.updated) {
      showToast(res.reloadTriggered
        ? t('Updated to v{version}. Reloading the plugin service — reopen this panel shortly.', { version: res.installedVersion })
        : t('Updated to v{version}. Restart the plugin service or Antigravity to load it.', { version: res.installedVersion }));
    } else if (res?.alreadyUpToDate) {
      showToast(t('Already on the latest version'));
    }
  } catch (err) {
    state.updateError = err.message;
    showToast(err.message, 'error');
  } finally {
    state.applyingUpdate = false;
    render();
  }
}

async function openExternalUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) return;
  if (state.capabilities?.openLinks) {
    try {
      const res = await app.openLink({ url });
      if (!res?.isError) return;
    } catch {
      // fall back to clipboard copy
    }
  }
  copyText(url);
}

async function loadThreadDetail(threadId, { silent = false } = {}) {
  if (state.disposed || !threadId) return;
  if (state.selectedThreadId !== threadId) {
    state.pendingCleanup = null;
    state.selectedDetail = null;
    state.selectedThreadId = threadId;
    render();
  }
  const request = ++state.detailRequest;
  let resolvedId = threadId;
  try {
    const detail = await callTool('get_codex_task_detail', { threadId });
    if (request !== state.detailRequest || state.selectedThreadId !== threadId) return;
    if (detail?.task?.id && detail.task.id !== state.selectedThreadId) {
      state.selectedThreadId = detail.task.id;
      resolvedId = detail.task.id;
    }
    state.selectedDetail = detail;
  } catch (err) {
    if (!silent && request === state.detailRequest && state.selectedThreadId === threadId) showToast(err.message, 'error');
  } finally {
    render();
  }
  if (state.selectedThreadId === resolvedId) requestVisibleData();
}

async function updateThreadPref(threadId, patch, toastMsg = '') {
  try {
    const res = await callTool('console_toggle_pin', { threadId, ...patch });
    if (patch.hidden === true && state.selectedThreadId === threadId) {
      state.pendingCleanup = null;
      const next = state.tasks.find((t) => !t.isSubagent && !t.hidden && t.id !== threadId);
      state.selectedThreadId = next ? next.id : null;
      if (!next) state.selectedDetail = null;
    }
    await refreshSnapshot({ silent: true });
    const msgText = patch.settled === true && res?.stoppedActive ? t('Stopped and settled') : toastMsg;
    if (msgText) showToast(msgText);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function triggerReadonly(threadId, prompt = '', preset = 'diagnose_blocker') {
  try {
    const res = await callTool('ask_codex_readonly', { threadId, prompt, preset });
    state.detailSubTab = 'ops';
    showToast(preset === 'diagnose_blocker' ? t('Read-only diagnosis started') : t('Read-only question started'));
    await loadThreadDetail(threadId, { silent: true });
    if (res?.op?.id) pollOp(res.op.id, threadId);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function stopRunningOp(opId) {
  if (!opId) return;
  try {
    const res = await callTool('console_stop_op', { opId });
    showToast(res?.alreadyFinished ? t('The operation has already ended') : t('Stopped'));
    await refreshSnapshot({ silent: true });
    if (state.selectedThreadId) {
      await loadThreadDetail(state.selectedThreadId, { silent: true });
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function waitForOpPoll(ms) {
  if (state.disposed) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      state.opPollTimers.delete(timer);
      resolve();
    }, ms);
    state.opPollTimers.set(timer, resolve);
  });
}

async function pollOp(opId, threadId) {
  for (let i = 0; i < 60 && !state.disposed; i++) {
    await waitForOpPoll(2500);
    if (state.disposed) return;
    try {
      const { op } = await callTool('console_get_op', { opId });
      if (!op || op.status !== 'running') {
        await refreshSnapshot({ silent: true });
        if (threadId && state.selectedThreadId === threadId) {
          await loadThreadDetail(threadId, { silent: true });
        }
        return;
      }
    } catch {
      return;
    }
  }
}

async function loadDiff(threadId, { force = false } = {}) {
  if (state.disposed || !threadId) return;
  let diff = state.diffs.get(threadId);
  if (diff?.loading || (diff?.result && !force)) return;
  if (!diff) {
    diff = { result: null, loading: false, error: '', open: new Set(), selected: new Set() };
    state.diffs.set(threadId, diff);
  }
  diff.loading = true;
  diff.error = '';
  render();
  try {
    const result = await callTool('console_diff', { threadId });
    const before = new Map(diff.result?.files?.map(file => [file.path, file.patch]) || []);
    const after = new Map(result.files?.map(file => [file.path, file.patch]) || []);
    for (const key of diff.selected) {
      const [path] = JSON.parse(key);
      if (before.get(path) !== after.get(path) || !after.has(path)) diff.selected.delete(key);
    }
    diff.result = result;
  } catch (err) {
    diff.error = err.message;
  } finally {
    diff.loading = false;
    render();
  }
}

async function loadFileDiff(threadId, filePath) {
  if (state.disposed || !threadId || !filePath) return;
  const diff = state.diffs.get(threadId);
  const entry = diff?.result?.files?.find(f => f.path === filePath);
  if (!entry || !entry.lazy || entry._loading) return;
  entry._loading = true;
  entry._error = '';
  render();
  try {
    const res = await callTool('console_diff', { threadId, filePath });
    const loaded = res?.files?.[0];
    if (loaded) {
      Object.assign(entry, loaded, { lazy: false, _loading: false, _error: '' });
    } else {
      entry.lazy = false;
      entry._loading = false;
    }
  } catch (err) {
    entry._loading = false;
    entry._error = err.message;
  } finally {
    render();
  }
}

const TASK_ACTION_TOOLS = {
  stop: 'console_stop',
  clean: 'console_clean_worktree',
  review: 'console_review',
};

async function runTaskAction(action, threadId, confirmUnmerged = false, confirmDirty = false) {
  const key = taskActionKey(action, threadId);
  if (state.taskActions.has(key)) return;
  state.taskActions.add(key);
  if (confirmUnmerged || confirmDirty) state.pendingCleanup = null;
  render();
  try {
    const args = action === 'clean'
      ? { threadId, confirmUnmerged, ...(confirmDirty ? { confirmDirty: true } : {}) }
      : { threadId };
    const res = await callTool(TASK_ACTION_TOOLS[action], args);
    if (action === 'clean' && res.requiresConfirmation) {
      state.pendingCleanup = { threadId, branch: res.branch, dirty: Boolean(res.dirty) };
      return;
    }
    if (action === 'review') {
      state.activeTab = 'tasks';
      state.detailSubTab = 'ops';
      await loadThreadDetail(threadId, { silent: true });
      showToast(t('Code review started'));
      if (res.op?.id && res.op.status === 'running') void pollOp(res.op.id, threadId);
    } else {
      const notice = action === 'stop' ? (res.alreadyFinished ? 'The operation has already ended' : 'Stopped') : 'Worktree cleaned';
      showToast(t(notice));
      await refreshSnapshot({ silent: true });
    }
  } catch (err) {
    if (action === 'clean' && !confirmDirty && err.code === 'WORKTREE_DIRTY') {
      state.pendingCleanup = { threadId, dirty: true };
    } else if (action === 'clean' && !confirmUnmerged && err.code === 'WORKTREE_UNMERGED') {
      state.pendingCleanup = { threadId };
    } else {
      showToast(err.message, 'error');
    }
  } finally {
    state.taskActions.delete(key);
    render();
  }
}

const EVENT_LABELS = new Map([
  ['thread.started', 'Run started'], ['turn.started', 'Run started'],
  ['turn.completed', 'Run finished'], ['turn.failed', 'Failed'],
  ['item.started', 'Item started'], ['item.updated', 'Item updated'], ['item.completed', 'Item completed'],
  ['error', 'Error'],
]);
const MAX_LIVE_EVENTS = 100;

function liveThread() {
  if (state.activeTab === 'subagents') {
    const agent = selectedAgent();
    return agent && { id: agent.threadId || agent.taskId, running: agent.status === 'running' };
  }
  if (state.activeTab !== 'tasks' || state.detailSubTab !== 'history') return null;
  const task = selectedTask();
  return task?.dispatchTask && { id: task.id, running: task.dispatchTask.status === 'running' };
}

async function refreshLiveEvents() {
  if (state.disposed) return;
  const thread = liveThread();
  if (!thread) return;
  let log = state.liveEvents.get(thread.id);
  if (!thread.running && log?.finished) return;
  if (!log) {
    log = { cursor: undefined, events: [], pending: false, finished: false, error: '' };
    state.liveEvents.set(thread.id, log);
  }
  if (log.pending) return;
  log.pending = true;
  try {
    const args = { threadId: thread.id };
    if (log.cursor !== undefined) args.cursor = log.cursor;
    const result = await callTool('console_events', args);
    if (result.reset) log.events = [];
    if (result.events?.length) log.events = [...log.events, ...result.events].slice(-MAX_LIVE_EVENTS);
    if (result.cursor !== undefined) log.cursor = result.cursor;
    log.finished = !thread.running;
    log.error = '';
  } catch (err) {
    log.error = err.message;
    if (!thread.running) log.finished = true;
  } finally {
    log.pending = false;
    render();
  }
}

async function exportDiagnostics() {
  if (state.exportingDiagnostics) return;
  state.exportingDiagnostics = true;
  render();
  try {
    const { bundle } = await callTool('console_diagnostics');
    if (state.disposed) return;
    if (!bundle) throw new Error(t('Diagnostics export is unavailable'));
    const filename = 'codex-console-diagnostics.json';
    const text = JSON.stringify(bundle, null, 2);
    if (state.capabilities.downloadFile) {
      const { isError } = await app.downloadFile({
        contents: [{ type: 'resource', resource: { uri: 'file:///' + filename, mimeType: 'application/json', text } }],
      });
      if (!isError) {
        showToast(t('Exported diagnostics'));
        return;
      }
    }
    state.diagnostics = { filename, text };
    state.modal = 'diagnostics';
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    state.exportingDiagnostics = false;
    render();
  }
}

function composerModeFor(task) {
  return state.composerMode === 'dispatch_resume' && !task.dispatchTask ? 'resume' : state.composerMode;
}

async function sendComposer() {
  const task = selectedTask();
  const msg = currentComposerText(task?.id).trim();
  if (!task || !msg || state.sendingMessage) return;
  state.sendingMessage = true;
  render();
  try {
    const res = await callTool('send_codex_message', {
      threadId: task.id,
      message: msg,
      mode: composerModeFor(task),
      allowDuplicate: state.allowDuplicate,
    });
    setComposerText('', task.id);
    if (state.composerMode === 'readonly') state.detailSubTab = 'ops';
    const op = res?.op;
    if (op?.status === 'failed') showToast(op.errorText || t('Send failed'), 'error');
    else if (op?.status === 'running') {
      showToast(t('Sent. Running in the background.'));
      pollOp(op.id, task.id);
    } else showToast(t('Sent to Codex'));
    await loadThreadDetail(task.id, { silent: true });
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    state.sendingMessage = false;
    render();
  }
}

async function sendBack(text) {
  if (!state.capabilities?.message) return;
  try {
    await app.sendMessage({ role: 'user', content: [{ type: 'text', text }] });
    showToast(t('Sent to this chat'));
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function openFile(absPath) {
  if (!absPath) return;
  let uri = String(absPath);
  if (!uri.startsWith('file://')) {
    let normalized = uri.replace(/^\\\\\?\\([A-Za-z]:\\)/, '$1').replace(/^\\\\\?\\UNC\\/, '//').replace(/\\/g, '/');
    if (normalized.startsWith('//')) {
      uri = `file:${encodeURI(normalized)}`;
    } else {
      if (/^[A-Za-z]:\//.test(normalized)) normalized = '/' + normalized;
      else if (!normalized.startsWith('/')) normalized = '/' + normalized;
      uri = `file://${encodeURI(normalized)}`;
    }
  }
  try {
    await app.request(
      { method: 'com.google.antigravity/toggle-aux-pane', params: { tabType: 'fileView', uri } },
      z.object({ isError: z.boolean().optional() }).passthrough()
    );
  } catch {
    showToast(t('Could not open the file in this view'), 'error');
  }
}

function copyText(str) {
  const fallbackCopy = () => {
    const ta = document.createElement('textarea');
    ta.value = String(str ?? '');
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand?.('copy') || false; } catch { ok = false; }
    ta.remove();
    return ok;
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(str).then(
      () => showToast(t('Copied')),
      () => showToast(fallbackCopy() ? t('Copied') : str)
    );
  } else {
    showToast(fallbackCopy() ? t('Copied') : str);
  }
}

// ---------------- Selectors ----------------

function selectedTask() {
  const detailTask = state.selectedDetail?.task;
  return detailTask?.id === state.selectedThreadId ? detailTask : state.tasks.find(t => t.id === state.selectedThreadId) || null;
}

function selectedAgent() {
  return state.managedAgents.find((a) => a.id === state.selectedAgentId) || state.managedAgents[0] || null;
}

function selectedBinding() {
  return state.bindings.find((b) => b.id === state.selectedBindingId) || state.bindings[0] || null;
}

function sortPriority(a, b) {
  const rank = (t) =>
    t.settled || t.status.code === 'settled' || t.status.code === 'archived'
      ? 4
      : t.status.code === 'running'
        ? 0
        : t.status.code === 'blocked'
          ? 1
          : t.isManagedDispatch
            ? 2
            : 3;
  const d = rank(a) - rank(b);
  return d !== 0 ? d : (b.updatedAtMs || 0) - (a.updatedAtMs || 0);
}

function filteredTasks() {
  const q = currentSearchQuery().trim().toLowerCase();
  return state.tasks.filter((t) => {
    if (t.isSubagent) return false;
    if (!q) return true;
    return `${t.title} ${t.projectName} ${t.branch} ${t.cwd} ${t.id} ${t.changeKeys.join(' ')}`
      .toLowerCase()
      .includes(q);
  });
}

function getCatState() {
  if (!state.uiPrefs.catLinkTaskStatus) return { mode: 'strolling', label: t('Pixel cat on a stroll. Click to play.') };
  const running = state.stats.runningCount + state.stats.runningOpsCount;
  const blocked = state.stats.goalBlockedCount;
  if (running > 0) {
    return { mode: 'working', label: t('Codex is working. Click to see tasks.') };
  }
  if (blocked > 0) {
    return { mode: 'blocked', label: t('Blocked tasks ({count}). Click to view.', { count: blocked }) };
  }

  // Determine recent activity within 12 minutes -> strolling; >= 12 min idle -> zZz sleeping
  const latestTaskMs = state.tasks.reduce((m, t) => Math.max(m, Number(t.updatedAtMs || 0)), 0);
  const latestActivity = Math.max(latestTaskMs, state.lastCatWakeMs) || state.openedAtMs;
  const idleMs = Date.now() - latestActivity;

  if (idleMs < SLEEP_IDLE_MS) {
    const leftMin = Math.max(1, Math.ceil((SLEEP_IDLE_MS - idleMs) / 60_000));
    return { mode: 'strolling', label: t('Pixel cat on a stroll. Sleeps after about {minutes} minutes of inactivity.', { minutes: leftMin }) };
  }
  return { mode: 'sleeping', label: t('Pixel cat is asleep. Click to wake it.') };
}

// ---------------- Topbar Widgets ----------------

function renderQuotaWidget() {
  const q = state.quota;
  const r = 6.2;
  const circ = 2 * Math.PI * r;
  const has = Boolean(q?.available && q?.bottleneck);
  const rem = has ? Math.round(q.bottleneck.remainingPercent) : null;
  const tone = quotaTone(rem);
  const offset = has ? circ * (1 - Math.max(0, Math.min(100, q.bottleneck.remainingPercent)) / 100) : circ;
  const plan = q?.planType ? String(q.planType).toUpperCase() : 'CODEX';

  const rows = has
    ? q.windows
        .map(
          (w) => `
          <div class="quota-row">
            <div class="quota-row-top">
              <span>${esc(quotaWindowLabel(w))}</span>
              <strong>${t('{percent}% remaining', { percent: Math.round(w.remainingPercent) })}</strong>
            </div>
            <div class="quota-bar-track">
              <div class="quota-bar-fill ${quotaTone(w.remainingPercent)}" style="width:${Math.max(0, Math.min(100, w.remainingPercent))}%"></div>
            </div>
            <div class="quota-row-sub">
              <span>${esc(t('{percent}% used', { percent: w.usedPercent }))}</span>
              <span>${esc(fmtReset(w.resetsAtMs))}</span>
            </div>
          </div>`
        )
        .join('')
    : `<div style="font-size:12px;color:var(--text-2)">${t('Codex quota is unavailable')}</div>`;

  return `
    <div class="quota-wrap">
      <button class="quota-btn" id="btnQuotaRing" aria-label="${t('Remaining Codex quota')}">
        <svg class="quota-ring" viewBox="0 0 16 16" aria-hidden="true">
          <circle class="quota-track" cx="8" cy="8" r="${r}"></circle>
          <circle class="quota-arc ${tone}" cx="8" cy="8" r="${r}" stroke-dasharray="${circ.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}"></circle>
        </svg>
        <span>${state.refreshingQuota ? '…' : has ? `${rem}%` : '--'}</span>
      </button>
      <div class="quota-popover" role="tooltip">
        <div class="quota-pop-head">
          <span class="quota-pop-title">${t('Remaining Codex quota')} <span class="plan-tag">${esc(plan)}</span></span>
          <button class="text-btn violet" id="btnQuotaRefresh">${state.refreshingQuota ? t('Syncing') : t('Sync now')}</button>
        </div>
        <div class="quota-pop-desc">${t('The ring shows the lower of the 5-hour and weekly balances. Click it to refresh.')}</div>
        ${rows}
        <div class="quota-pop-foot">
          ${q?.resetCreditsAvailable > 0 ? `<span>${esc(t('Free quota resets available ({count})', { count: q.resetCreditsAvailable }))}</span>` : ''}
          ${q?.credits?.hasCredits ? `<span>${esc(t('Extra credits {balance}', { balance: q.credits.unlimited ? t('Unlimited') : q.credits.balance }))}</span>` : ''}
          <span>${t('Source {source}', { source: q?.source === 'live' ? t('Live') : t('Local cache') })} · ${esc(relTime(q?.updatedAtMs))}</span>
        </div>
      </div>
    </div>
  `;
}

// ---------------- Unified Left Rail (Consistent Across All 3 Tabs!) ----------------

function renderTaskRow(task, inHiddenDrawer = false) {
  const sel = task.id === state.selectedThreadId;
  const menuOpen = state.openMenu?.threadId === task.id && state.openMenu?.source === 'row';
  const snippet = task.latestReply || task.branch || task.projectName;
  const subMeta = [task.projectName, task.branch].filter(Boolean).join(' · ');
  return `
    <div class="task-row ${sel ? 'selected' : ''} ${task.settled ? 'settled' : ''} ${menuOpen ? 'menu-open' : ''}" data-select-thread="${esc(task.id)}">
      <div class="task-row-top">
        <span class="status-dot ${dotClass(task.status.code)}"></span>
        <span class="task-row-title" title="${esc(task.title)}">${esc(task.title)}</span>
        <span class="task-row-time">${esc(relTime(task.updatedAtMs))}</span>
      </div>
      ${subMeta ? `<div class="task-row-meta">${esc(subMeta)}</div>` : ''}
      <div class="task-row-sub">
        <span class="task-row-snippet ${!task.settled && task.status.code === 'blocked' ? 'warn' : ''}">${esc(snippet)}</span>
        <span class="row-actions">
          ${!inHiddenDrawer ? `
            <button
              type="button"
              class="row-micro-btn ${task.pinned ? 'pinned' : ''} tip-trigger tip-top-right"
              data-pin-thread="${esc(task.id)}"
              data-pinned="${task.pinned ? '1' : '0'}"
              data-tip="${task.pinned ? t('Unpin') : t('Pin to top')}"
              aria-label="${task.pinned ? t('Unpin') : t('Pin to top')}"
            >${task.pinned ? '★' : '☆'}</button>
          ` : ''}
          <button
            type="button"
            class="row-micro-btn tip-trigger tip-top-right"
            data-hide-thread="${esc(task.id)}"
            data-hidden="${inHiddenDrawer ? '1' : '0'}"
            data-tip="${inHiddenDrawer ? t('Restore hidden task') : t('Move to hidden tasks')}"
            aria-label="${inHiddenDrawer ? t('Restore hidden task') : t('Move to hidden tasks')}"
          >${inHiddenDrawer ? ICON_RESTORE : ICON_HIDE}</button>
          <button
            type="button"
            class="row-micro-btn ${menuOpen ? 'active' : ''} tip-trigger tip-top-right"
            data-thread-menu="${esc(task.id)}"
            data-menu-source="row"
            data-tip="${t('More actions')}"
            aria-label="${t('More actions')}"
            aria-haspopup="menu"
            aria-expanded="${menuOpen ? 'true' : 'false'}"
          >${ICON_MORE}</button>
        </span>
      </div>
    </div>
  `;
}

function renderTasksLeftRail() {
  const all = filteredTasks();
  const visible = all.filter((t) => !t.hidden);
  const hidden = all.filter((t) => t.hidden);

  const pinned = visible.filter((t) => t.pinned).sort(sortPriority);
  const unpinned = visible.filter((t) => !t.pinned);
  const agy = unpinned.filter((t) => t.isAgyDispatched).sort(sortPriority);
  const desktop = unpinned.filter((t) => !t.isAgyDispatched);
  const query = currentSearchQuery();
  const desktopOpen = state.showDesktopTasks ?? (Boolean(query.trim()) || agy.length === 0);

  let itemsHtml = '';
  if (!visible.length && !hidden.length) {
    itemsHtml = `<div class="detail-empty">${t('No matching tasks')}</div>`;
  } else {
    if (pinned.length) {
      itemsHtml += `<div class="list-group-label"><span>${t('Pinned')}</span><span>${pinned.length}</span></div>`;
      itemsHtml += pinned.map((t) => renderTaskRow(t, false)).join('');
    }
    if (agy.length) {
      itemsHtml += `<div class="list-group-label"><span>Antigravity</span><span>${agy.length}</span></div>`;
      itemsHtml += agy.map((t) => renderTaskRow(t, false)).join('');
    }
    if (desktop.length) {
      itemsHtml += `<button class="list-group-label toggle tip-trigger tip-top" id="btnToggleDesktop" aria-expanded="${desktopOpen}" data-tip="${t('Show or collapse GPT desktop sessions')}"><span>${desktopOpen ? '▾' : '▸'} GPT</span><span>${desktop.length}</span></button>`;
      if (desktopOpen) itemsHtml += desktop.map((t) => renderTaskRow(t, false)).join('');
    }
  }

  const hiddenDrawerHtml = hidden.length
    ? `
      <div class="hidden-drawer">
        <button class="hidden-drawer-toggle" id="btnToggleHidden">
          <span>${state.showHiddenDrawer ? '▾' : '▸'} ${t('Hidden')}</span>
          <span>${hidden.length}</span>
        </button>
        ${state.showHiddenDrawer ? `<div class="hidden-drawer-body">${hidden.map((t) => renderTaskRow(t, true)).join('')}</div>` : ''}
      </div>`
    : '';

  return `
    <aside class="left-rail">
      <div class="search-wrap">
        <input id="searchInput" class="search-input" type="text" placeholder="${t('Search tasks, projects, branches…')}" value="${esc(query)}" />
      </div>
      <div class="task-list">${itemsHtml}</div>
      ${hiddenDrawerHtml}
    </aside>
  `;
}

function renderSubagentsLeftRail() {
  const query = currentSearchQuery();
  const q = query.trim().toLowerCase();
  const list = state.managedAgents.filter((a) =>
    !q ? true : `${a.title} ${a.taskId} ${a.branch} ${a.projectName} ${a.summary}`.toLowerCase().includes(q)
  );
  const cur = selectedAgent();

  const itemsHtml = !list.length
    ? `<div class="detail-empty">${t('No managed subagents')}</div>`
    : `<div class="list-group-label"><span>${t('Managed worktrees')}</span><span>${list.length}</span></div>` +
      list
        .map((a) => {
          const sel = cur && a.id === cur.id;
          return `
            <div class="task-row ${sel ? 'selected' : ''}" data-select-agent="${esc(a.id)}">
              <div class="task-row-top">
                <span class="status-dot ${dotClass(a.status)}"></span>
                <span class="task-row-title" title="${esc(a.title)}">${esc(a.title)}</span>
              </div>
              <div class="task-row-meta">${esc([a.branch, a.model].filter(Boolean).join(' · '))}</div>
              <div class="task-row-sub">
                <span class="task-row-snippet">${esc(a.summary || a.worktreePath)}</span>
              </div>
            </div>`;
        })
        .join('');

  return `
    <aside class="left-rail">
      <div class="rail-search-row">
        <input id="searchInput" class="search-input" type="text" placeholder="${t('Search subagents…')}" value="${esc(query)}" />
        <button class="icon-btn accent tip-trigger tip-bottom-right" id="btnSpawnFromTab" data-tip="${t('New managed Codex subagent')}">+</button>
      </div>
      <div class="task-list">${itemsHtml}</div>
    </aside>
  `;
}

function renderCollabLeftRail() {
  const query = currentSearchQuery();
  const q = query.trim().toLowerCase();
  const list = state.bindings.filter((b) =>
    !q ? true : `${b.changeKey} ${b.goalTitle} ${b.ownerRole} ${b.threadId || ''}`.toLowerCase().includes(q)
  );
  const cur = selectedBinding();

  const itemsHtml = !list.length
    ? `<div class="detail-empty">${t('No collaboration bindings')}</div>`
    : `<div class="list-group-label"><span>${t('Change binding')}</span><span>${list.length}</span></div>` +
      list
        .map((b) => {
          const sel = cur && b.id === cur.id;
          return `
            <div class="task-row ${sel ? 'selected' : ''}" data-select-binding="${esc(b.id)}">
              <div class="task-row-top">
                <span class="status-dot ${dotClass(b.status)}"></span>
                <span class="task-row-title" title="${esc(b.changeKey)}">${esc(b.changeKey)}</span>
                <span class="plan-tag">${esc(ownerLabel(b.ownerRole))}</span>
              </div>
              <div class="task-row-sub">
                <span class="task-row-snippet">${esc(b.goalTitle)}</span>
              </div>
            </div>`;
        })
        .join('');

  return `
    <aside class="left-rail">
      <div class="rail-search-row">
        <input id="searchInput" class="search-input" type="text" placeholder="${t('Search collaboration bindings…')}" value="${esc(query)}" />
        <button class="icon-btn accent tip-trigger tip-bottom-right" id="btnNewBinding" data-tip="${t('Link a change to a Codex session')}">+</button>
      </div>
      <div class="task-list">${itemsHtml}</div>
    </aside>
  `;
}

// ---------------- Right Detail Panes ----------------

function renderProgressCard(progress, threadId) {
  const { steps, statusCode, currentAction, summary } = progress;
  const expanded = state.progressExpandedByThread.get(threadId) ?? (window.innerWidth > 640);
  const hasSteps = steps.length > 0;
  const running = statusCode === 'running' || statusCode === 'goal_active';
  const marks = { done: '✓', in_progress: '●', failed: '✕', pending: '○' };
  const labels = { done: t('Completed'), in_progress: t('In progress'), failed: t('Failed'), pending: t('Pending') };
  return `
    <div class="progress-dock">
      <section class="progress-card" aria-label="${t('Task progress')}">
        ${hasSteps ? `<button type="button" class="progress-head" id="btnToggleProgress" aria-expanded="${expanded}">` : '<div class="progress-head static">'}
          <span class="status-dot ${dotClass(statusCode)}" aria-hidden="true"></span>
          <span class="progress-badge tone-${esc(progress.statusTone)}">${esc(statusLabel(statusCode, progress.statusLabel))}</span>
          <div class="progress-copy">
            <span class="progress-summary">${esc(summary)}</span>
            ${running && currentAction && currentAction !== summary ? `<div class="progress-live">${esc(currentAction)}</div>` : ''}
          </div>
          ${hasSteps ? `<span class="progress-count">${esc(t('{completed}/{total} steps', { completed: progress.completedSteps, total: progress.totalSteps }))}</span>
            <span class="progress-caret" aria-hidden="true">${expanded ? '▴' : '▾'}</span></button>` : '</div>'}
        ${hasSteps ? `<progress class="progress-bar" aria-label="${t('Completed steps')}" value="${esc(progress.completedSteps)}" max="${esc(steps.length)}"></progress>` : ''}
        ${hasSteps && expanded ? `<ol class="progress-steps">${steps.map((step, i) => `
          <li class="step-${esc(step.status)}"><span class="step-mark" aria-label="${esc(labels[step.status])}">${esc(marks[step.status])}</span>
            <span>${i + 1}. ${esc(step.title)}</span></li>`).join('')}</ol>` : ''}
      </section>
    </div>`;
}

function historyKey(threadId, message) {
  return JSON.stringify([threadId, message.turnId, message.id ?? message.ordinal]);
}

function renderTraceRow(message, threadId) {
  const key = historyKey(threadId, message);
  const firstLine = oneLineClean(message.text.split('\n')[0]).slice(0, 130);
  return `<details class="trace-row" id="row-${esc(key)}" data-trace-row="${esc(key)}" ${state.openTraceRows.has(key) ? 'open' : ''}>
    <summary id="row-head-${esc(key)}">
      <span class="trace-kind">${esc(t(TRACE_LABELS.get(message.type)))}</span>
      <span class="trace-line">${esc(firstLine)}</span>
      <span class="trace-time">${esc(clockTime(message.createdAtMs))}</span>
    </summary>
    <div class="trace-body">${esc(message.text)}</div>
  </details>`;
}

function renderTraceGroup(items, threadId, before, after) {
  // Both message boundaries survive a sort reversal. The closing boundary
  // also identifies a group whose oldest items age out of the history window.
  const oldest = state.historyNewestFirst ? items.at(-1) : items[0];
  const latest = state.historyNewestFirst ? items[0] : items.at(-1);
  const key = before ? 'after-' + historyKey(threadId, before) : 'from-' + historyKey(threadId, oldest);
  const endKey = after ? 'before-' + historyKey(threadId, after) : !before ? 'start-' + threadId : '';
  const isOpen = state.openTraceGroups.has(key) || state.openTraceGroups.has(endKey);
  const counts = new Map();
  for (const item of items) counts.set(item.type, (counts.get(item.type) || 0) + 1);
  const breakdown = [...TRACE_LABELS].filter(([type]) => counts.has(type)).map(([type, label]) =>
    `<span class="trace-pill">${esc(t(label))} ${counts.get(type)}</span>`).join('');
  return `<details class="trace-group" id="group-${esc(key)}" data-trace-group="${esc(key)}" data-trace-end="${esc(endKey)}" ${isOpen ? 'open' : ''}>
    <summary id="group-head-${esc(key)}">
      <span class="trace-caret" aria-hidden="true"></span>
      <span class="trace-group-title">${t('Trace events ({count})', { count: items.length })}</span>
      <span class="trace-breakdown">${breakdown}</span>
      <span class="trace-time">${esc(clockTime(latest.createdAtMs))}</span>
    </summary>
    <div class="trace-group-body">${items.map(item => renderTraceRow(item, threadId)).join('')}</div>
  </details>`;
}

function renderHistory(detail, task) {
  const msgs = detail?.messages || [];
  const errBanner = detail?.latestError?.message
    ? `<section class="turn-error-banner" role="alert">
        <div class="turn-error-head">
          <span class="status-dot failed"></span>
          <strong>${esc(task.status?.code === 'limited' ? t('Quota limit reached') : t('Run failed'))}</strong>
        </div>
        <p>${esc(detail.latestError.message)}</p>
      </section>`
    : '';
  if (!msgs.length && !errBanner) return `<div class="detail-empty">${t('No activity yet')}</div>`;
  const ordered = state.historyNewestFirst ? [...msgs].reverse() : msgs;
  const canSend = Boolean(state.capabilities?.message);
  const latestMessage = msgs.findLast(m => !TRACE_LABELS.has(m.type));
  const entries = [];
  for (let i = 0; i < ordered.length; i++) {
    const m = ordered[i];
    if (TRACE_LABELS.has(m.type)) {
      if (state.uiPrefs.traceDisplayMode === 'expanded') {
        entries.push(renderTraceRow(m, task.id));
      } else {
        const start = i;
        while (i + 1 < ordered.length && TRACE_LABELS.has(ordered[i + 1].type)) i++;
        const previous = ordered[start - 1];
        const next = ordered[i + 1];
        entries.push(renderTraceGroup(ordered.slice(start, i + 1), task.id,
          state.historyNewestFirst ? next : previous, state.historyNewestFirst ? previous : next));
      }
      continue;
    }
    const isLatest = m === latestMessage;
    const isUser = m.type === 'userMessage';
    const role = isUser ? t('Orchestrator') : m.type === 'plan' ? t('Plan') : 'Codex';
    entries.push(`
      <article class="msg-card ${isUser ? 'user' : ''} ${isLatest ? 'latest' : ''}" id="message-${esc(historyKey(task.id, m))}">
        <div class="msg-head">
          <span class="msg-role">${isLatest ? '<span class="latest-dot"></span>' : ''}${esc(role)}</span>
          <div style="display:flex;align-items:center;gap:6px">
            <span>${esc(clockTime(m.createdAtMs))}</span>
            ${canSend && !isUser ? `<button class="text-btn violet" data-send-back="${esc(`【${task.title} (${task.shortId})】\n${m.text}`)}">${t('Send to Chat')}</button>` : ''}
          </div>
        </div>
        <div class="msg-body">${isUser ? esc(m.text) : renderMd(m.text)}</div>
      </article>`);
  }
  return `<div class="feed-inner" data-history-order="${state.historyNewestFirst}">${errBanner}${entries.join('')}</div>`;
}

function renderOps(detail, task) {
  const ops = detail?.ops || [];
  const canSend = Boolean(state.capabilities?.message);
  if (!ops.length) {
    return `<div class="detail-empty"><button class="text-btn violet" id="btnEmptyDiagnose">${t('Diagnose blocker')}</button></div>`;
  }
  const names = {
    diagnose_blocker: t('Blocker diagnosis'),
    readonly_ask: t('Read-only question'),
    queue_send: t('Queue'),
    exec_resume: t('Resume'),
    dispatch_resume: t('Dispatch resume'),
    spawn_worker: t('New subagent'),
    dispatch_review: t('Code review'),
    code_review: t('Code review'),
    review: t('Code review'),
  };
  return `<div class="feed-inner">${ops
    .map((op) => {
      const chatText = `【${task.title} (${task.shortId}) · ${names[op.opType] || op.opType}】\n${op.outputText || op.errorText || op.status}`;
      return `
        <article class="op-card ${esc(op.status)}">
          <div class="msg-head">
            <span class="msg-role">${esc(names[op.opType] || op.opType)} · ${esc(statusLabel(op.status))}</span>
            <div style="display:flex;align-items:center;gap:6px">
              <span>${esc(clockTime(op.startedAt))}</span>
              ${op.status === 'running' ? `<button class="text-btn danger" data-stop-op="${esc(op.id)}">${t('Stop')}</button>` : ''}
              ${canSend && op.status !== 'running' ? `<button class="text-btn violet" data-send-back="${esc(chatText)}">${t('Send to Chat')}</button>` : ''}
            </div>
          </div>
          <div class="op-prompt">${esc(op.prompt)}</div>
          ${op.outputText ? `<div class="msg-body">${renderMd(op.outputText)}</div>` : ''}
          ${op.errorText ? `<div class="op-err">${esc(op.errorText)}</div>` : ''}
        </article>`;
    })
    .join('')}</div>`;
}

function renderPatchLines(lines) {
  return lines.map(line => {
    const tone = /^(?:\+\+\+ |--- |diff --git |index |rename |similarity )/.test(line) ? 'meta'
      : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'delete' : 'context';
    return `<span class="diff-line diff-${tone}">${esc(line) || ' '}</span>`;
  }).join('');
}

function renderGit(git, task) {
  const diff = state.diffs.get(task.id);
  const files = new Map();
  for (const file of git?.files || []) files.set(file.file, { ...file, path: file.file });
  for (const file of diff?.result?.files || []) files.set(file.path, { ...files.get(file.path), ...file });
  const canSend = Boolean(state.capabilities.message);
  const controls = `
    <div class="diff-tools">
      <button type="button" class="text-btn" id="btnRefreshDiff" ${diff?.loading ? 'disabled' : ''}>${t('Refresh diff')}</button>
      ${canSend ? `<button type="button" class="text-btn violet" id="btnSendReview" ${diff?.selected.size ? '' : 'disabled'}>${t('Send Review to Chat')}</button>` : ''}
    </div>`;
  const indicator = diff?.error ? `<div class="op-err" role="alert">${esc(diff.error)}</div>`
    : diff?.loading ? `<div class="detail-empty">${t('Fetching changes…')}</div>` : '';
  const emptyText = git && !git.isGit ? t('This directory is outside a Git repository') : t('Working tree is clean');
  const note = diff?.result?.truncated ? `<p class="settings-warn">${t('Some changes were omitted')}</p>` : '';
  const rows = [...files.values()].map(file => {
    const key = diffKey(file.path);
    const encoded = esc(key);
    const isLazy = Boolean(file.lazy && !file.patch);
    const { header, hunks } = file.patch ? splitPatch(file.patch) : { header: [], hunks: [] };
    const isSelected = diff?.selected.has(key);
    return `<article class="diff-file">
      <div class="git-row">
        <div class="diff-file-title">
          ${canSend && file.patch ? `<input type="checkbox" id="diff-check-${encoded}" data-review-selection="${encoded}" aria-label="${t('Select file for review')} ${esc(file.path)}" ${isSelected ? 'checked' : ''}>` : ''}
          <span><span class="git-xy">${esc(file.xy || 'M')}</span>${esc(file.path)}</span>
        </div>
        ${file.absPath ? `<button class="text-btn violet" data-open-file="${esc(file.absPath)}">${t('Open')}</button>` : ''}
      </div>
      ${file.patch ? `
        <details class="diff-patch" data-diff-file="${encoded}" data-diff-path="${esc(file.path)}" id="diff-file-${encoded}" ${diff?.open.has(key) ? 'open' : ''}>
          <summary id="diff-head-${encoded}">${t('Show diff')}${file.truncated ? ` · ${t('Patch truncated')}` : ''}</summary>
          <pre class="diff-code">${renderPatchLines(header)}</pre>
          ${hunks.map((lines, index) => {
            const hunk = diffKey(file.path, index);
            const hunkId = esc(hunk);
            return `<div class="diff-hunk">
              ${canSend ? `<label class="diff-pick"><input type="checkbox" id="diff-check-${hunkId}" data-review-selection="${hunkId}" ${isSelected || diff.selected.has(hunk) ? 'checked' : ''} ${isSelected ? 'disabled' : ''}> ${t('Select hunk for review')}</label>` : ''}
              <pre class="diff-code"><span class="diff-line diff-hunk-head">${esc(lines[0])}</span>${renderPatchLines(lines.slice(1))}</pre>
            </div>`;
          }).join('')}
        </details>` : isLazy ? `
        <details class="diff-patch" data-diff-file="${encoded}" data-diff-path="${esc(file.path)}" data-diff-lazy="1" id="diff-file-${encoded}" ${diff?.open.has(key) ? 'open' : ''}>
          <summary id="diff-head-${encoded}">${t('Show diff')}${file.binary ? ` · ${t('Binary file')}` : ''}</summary>
          ${file._loading ? `<div class="detail-empty">${t('Loading diff…')}</div>`
            : file._error ? `<div class="op-err">${esc(file._error)}</div>`
            : `<div class="detail-empty">${t('Click to load diff')}</div>`}
        </details>` : ''}
    </article>`;
  }).join('');
  return `<div class="feed-inner" data-diff-thread="${esc(task.id)}">${controls}${indicator}${note}${rows || (!indicator ? `<div class="detail-empty">${emptyText}</div>` : '')}</div>`;
}

function taskActionKey(action, threadId) {
  return JSON.stringify([action, threadId]);
}

function renderTaskActions(threadId, status, worktree) {
  const button = (action, label, tone) => `<button type="button" class="text-btn ${tone}"
    id="task-action-${action}" data-task-action="${action}" data-task-thread="${esc(threadId)}"
    ${state.taskActions.has(taskActionKey(action, threadId)) ? 'disabled' : ''}>${t(label)}</button>`;
  if (status === 'running') return button('stop', 'Stop', 'danger');
  return worktree && !['cleaned', 'partial_cleaned'].includes(status)
    ? button('review', 'Run Code Review', 'violet') + button('clean', 'Clean Worktree', '')
    : '';
}

function renderCleanupConfirmation(threadId) {
  if (state.pendingCleanup?.threadId !== threadId) return '';
  const isDirty = Boolean(state.pendingCleanup.dirty);
  return `<section class="cleanup-confirmation" role="alert" aria-labelledby="cleanupHeading">
    <strong id="cleanupHeading">${isDirty ? t('Clean dirty worktree?') : t('Clean unmerged worktree?')}</strong>
    <p>${isDirty
      ? t('This worktree contains uncommitted or untracked files. Force cleaning will permanently delete them.')
      : t('This worktree contains changes that are not merged. Cleaning can discard those changes.')}</p>
    <button type="button" class="text-btn danger" id="btnConfirmCleanup" data-task-thread="${esc(threadId)}" ${isDirty ? 'data-confirm-dirty="1"' : ''}>${isDirty ? t('Force clean') : t('Confirm cleanup')}</button>
    <button type="button" class="text-btn" id="btnCancelCleanup">${t('Cancel')}</button>
  </section>`;
}

function renderLiveEvents(threadId, running) {
  const log = state.liveEvents.get(threadId);
  if (!running && !log?.events.length) return '';
  const listHtml = log?.events.length ? `<ol>${log.events.map(event => {
    const item = event.item || {};
    const text = event.text || event.message || event.error?.message || item.text || item.command || item.aggregated_output || '';
    const type = EVENT_LABELS.get(event.type);
    return `<li><strong>${esc(type ? t(type) : event.type || t('Item updated'))}</strong>${text ? `<span>${esc(String(text).slice(0, 3000))}</span>` : ''}</li>`;
  }).join('')}</ol>` : `<p>${t('Waiting for new events…')}</p>`;
  if (!running) {
    return `<details class="live-logs collapsed-log" data-finished-log="${esc(threadId)}" ${state.openFinishedLogs.has(threadId) ? 'open' : ''}>
      <summary class="detail-section-title">${t('Run log ({count})', { count: log.events.length })}</summary>
      ${log?.error ? `<p class="op-err">${t('Log temporarily unavailable')}</p>` : ''}
      ${listHtml}
    </details>`;
  }
  return `<section class="live-logs" aria-label="${t('Live run log')}">
    <header class="detail-section-title"><span class="status-dot running"></span>${t('Live run log')}</header>
    ${log?.error ? `<p class="op-err">${t('Log temporarily unavailable')}</p>` : ''}
    ${listHtml}
  </section>`;
}

function renderChildThreadsStrip(childThreads) {
  if (!childThreads?.length) return '';
  return `<div class="child-threads-strip" aria-label="${t('Subagents')}">
    <span class="child-strip-label">${t('Subagents')} (${childThreads.length})</span>
    <div class="child-chips">
      ${childThreads.map(child => `
        <button type="button" class="child-chip" data-select-thread="${esc(child.id)}" title="${esc(child.title)}">
          <span class="status-dot ${dotClass(child.status?.code)}"></span>
          <span class="child-chip-name">${esc(child.title)}</span>
          ${child.tokensUsed ? `<span class="child-chip-meta">${esc(fmtTokens(child.tokensUsed))}</span>` : ''}
        </button>`).join('')}
    </div>
  </div>`;
}

function renderTaskDetailPane() {
  const task = selectedTask();
  if (!task) return `<main class="detail-pane"><div class="detail-empty">${t('Select a task')}</div></main>`;
  const detail = state.selectedDetail?.task?.id === task.id ? state.selectedDetail : null;
  const git = detail?.git;
  const metaParts = [
    task.projectName,
    task.branch,
    task.model,
    fmtTokens(task.tokensUsed),
    fmtDuration(task.durationSec),
  ].filter(Boolean);
  const mode = composerModeFor(task);
  const cleanup = renderCleanupConfirmation(task.id);
  const modeTip = t(MODE_TIPS[mode] || MODE_TIPS.queue);
  const runningOp = detail?.ops?.find((o) => o.status === 'running') || null;
  const changesCount = git?.totalFiles || git?.files?.length || 0;

  return `
    <main class="detail-pane">
      <header class="doc-header">
        <div class="doc-title-row">
          <div class="doc-title tip-trigger" id="btnRenameTask" data-tip="${t('Rename this task')}">${esc(task.title)}</div>
          <div class="doc-actions">
            ${task.dispatchTask ? renderTaskActions(task.id, task.dispatchTask.status, task.dispatchTask.isolation === 'worktree' && task.dispatchTask.worktreeExists !== false) : ''}
            ${runningOp ? `<button class="text-btn danger tip-trigger tip-bottom-right" data-stop-op="${esc(runningOp.id)}" data-tip="${t('Stop the current background operation')}">${t('Stop')}</button>` : ''}
            <button class="text-btn violet tip-trigger tip-bottom-right tip-wrap" id="btnDiagnoseBlocker" data-tip="${t('Inspect progress and blockers in a read-only fork')}">${t('Diagnostics')}</button>
            <button class="text-btn tip-trigger tip-bottom-right tip-wrap" id="btnOpenReadonlyModal" data-tip="${t('Ask a custom question in a read-only fork')}">${t('Read-only')}</button>
            <button class="icon-btn tip-trigger tip-bottom-right" id="btnDetailPin" data-tip="${task.pinned ? t('Unpin') : t('Pin this task')}">${task.pinned ? '★' : '☆'}</button>
            <button class="icon-btn tip-trigger tip-bottom-right" id="btnDetailHide" data-tip="${task.hidden ? t('Restore hidden task') : t('Move to hidden tasks')}">${task.hidden ? ICON_RESTORE : ICON_HIDE}</button>
            <button type="button" class="icon-btn tip-trigger tip-bottom-right ${state.openMenu?.threadId === task.id && state.openMenu?.source === 'detail' ? 'active' : ''}" id="btnDetailMore" data-thread-menu="${esc(task.id)}" data-menu-source="detail" data-tip="${t('More actions')}" aria-label="${t('More actions')}" aria-haspopup="menu" aria-expanded="${state.openMenu?.threadId === task.id && state.openMenu?.source === 'detail' ? 'true' : 'false'}">${ICON_MORE}</button>
          </div>
        </div>
        <div class="doc-meta">
          ${task.isSubagent && task.parentThreadId ? `<button type="button" class="text-btn violet parent-back-btn" data-select-thread="${esc(task.parentThreadId)}">← ${t('Back to parent')}</button><span class="meta-sep">·</span>` : ''}
          <span class="meta-mono tip-trigger" id="btnCopyThreadId" data-tip="${t('Copy the full thread ID')}">${esc(task.shortId)}</span>
          ${task.settled ? `<span class="meta-pill settled">${t('Settled')}</span>` : ''}
          ${metaParts.map((p) => `<span class="meta-sep">·</span><span>${esc(p)}</span>`).join('')}
          ${git?.hasBlackboard ? `<span class="meta-sep">·</span><button class="text-btn violet" style="padding:0 4px" data-open-file="${esc(git.blackboardPath)}">BLACKBOARD</button>` : ''}
        </div>
        ${renderChildThreadsStrip(detail?.childThreads)}
      </header>
      ${cleanup}

      <div class="sub-nav">
        <div class="sub-nav-tabs">
          <button class="sub-tab-btn ${state.detailSubTab === 'history' ? 'active' : ''}" data-subtab="history">${t('Activity')}</button>
          <button class="sub-tab-btn ${state.detailSubTab === 'ops' ? 'active' : ''}" data-subtab="ops">${t('Diagnostics')}${detail?.ops?.length ? ` (${detail.ops.length})` : ''}</button>
          <button class="sub-tab-btn ${state.detailSubTab === 'git' ? 'active' : ''}" data-subtab="git">${t('Changes')}${changesCount ? ` (${changesCount})` : ''}</button>
        </div>
        ${state.detailSubTab === 'history' ? `<div class="sub-nav-actions">
          <button type="button" class="text-btn tip-trigger tip-bottom-right tip-wrap" id="btnToggleTraceMode"
            data-tip="${t('Toggle grouped or individual traces and save your preference')}" ${state.savingPrefs ? 'disabled' : ''}>${t('Traces {mode}', { mode: state.uiPrefs.traceDisplayMode === 'grouped' ? t('Grouped') : t('Expanded') })}</button>
          <button type="button" class="text-btn tip-trigger tip-bottom-right" id="btnToggleHistoryOrder" data-tip="${t('Change activity order')}">${state.historyNewestFirst ? t('↓ Newest') : t('↑ Oldest')}</button>
        </div>` : ''}
      </div>

      ${state.detailSubTab === 'history' && state.uiPrefs.progressCardEnabled && detail?.progress ? renderProgressCard(detail.progress, task.id) : ''}
      <div class="detail-scroll">
        ${state.detailSubTab === 'history' && task.dispatchTask ? renderLiveEvents(task.id, task.dispatchTask.status === 'running') : ''}
        ${state.detailSubTab === 'history' ? renderHistory(detail, task) : ''}
        ${state.detailSubTab === 'ops' ? renderOps(detail, task) : ''}
        ${state.detailSubTab === 'git' ? renderGit(git, task) : ''}
      </div>

      <div class="composer-zone">
        <div class="composer-card">
          <textarea id="composerInput" placeholder="${t('Message Codex…')}">${esc(currentComposerText(task.id))}</textarea>
          <div class="composer-foot">
            <div class="composer-left">
              <span class="tip-trigger tip-top tip-wrap" data-tip="${esc(modeTip)}">
                <select class="mode-select" id="composerMode" aria-label="${t('Send mode')}">
                  <option value="queue" ${mode === 'queue' ? 'selected' : ''}>${t('Queue')}</option>
                  <option value="resume" ${mode === 'resume' ? 'selected' : ''}>${t('Resume')}</option>
                  ${task.dispatchTask ? `<option value="dispatch_resume" ${mode === 'dispatch_resume' ? 'selected' : ''}>${t('Dispatch resume')}</option>` : ''}
                  <option value="readonly" ${mode === 'readonly' ? 'selected' : ''}>${t('Read-only question')}</option>
                </select>
              </span>
              <label class="dup-toggle tip-trigger tip-top tip-wrap" data-tip="${t('Allow an identical message to be sent again within 60 seconds')}">
                <input id="chkAllowDup" type="checkbox" ${state.allowDuplicate ? 'checked' : ''} />
                ${t('Allow repeat')}
              </label>
            </div>
            <button class="send-circle tip-trigger tip-top-right" id="btnSendCodex" data-tip="${t('Send to Codex (Cmd / Ctrl + Enter)')}" ${state.sendingMessage ? 'disabled' : ''}>↑</button>
          </div>
        </div>
      </div>
    </main>
  `;
}

function renderSubagentDetailPane() {
  const a = selectedAgent();
  if (!a) {
    return `<main class="detail-pane"><div class="detail-empty"><button class="solid-btn" id="btnSpawnEmpty">+ ${t('New managed subagent')}</button></div></main>`;
  }
  const canSend = Boolean(state.capabilities?.message);
  const metaParts = [statusLabel(a.status), a.branch, a.model, a.effort, a.difficulty, fmtTokens(a.tokensUsed)].filter(Boolean);
  const sendText = [t('Managed subagent {taskId}', { taskId: a.taskId }),
    t('Status {status} · Branch {branch}', { status: statusLabel(a.status), branch: a.branch }),
    `Worktree: ${a.worktreePath}`, a.summary || ''].join('\n');

  return `
    <main class="detail-pane">
      <header class="doc-header">
        <div class="doc-title-row">
          <div class="doc-title">${esc(a.title)}</div>
          <div class="doc-actions">
            ${renderTaskActions(a.threadId || a.taskId, a.status, a.worktreeExists && a.isolation === 'worktree')}
            ${a.threadId ? `<button class="text-btn tip-trigger tip-bottom-right" data-jump-thread="${esc(a.threadId)}" data-tip="${t('Open this subagent’s live conversation')}">${t('Open thread')}</button>` : ''}
            ${canSend ? `<button class="text-btn violet tip-trigger tip-bottom-right" data-send-back="${esc(sendText)}" data-tip="${t('Send the subagent summary to the current Antigravity chat')}">${t('Send to Chat')}</button>` : ''}
          </div>
        </div>
        <div class="doc-meta">
          <span class="meta-mono">${esc(a.taskId)}</span>
          ${metaParts.map((p) => `<span class="meta-sep">·</span><span>${esc(p)}</span>`).join('')}
        </div>
      </header>
      ${renderCleanupConfirmation(a.threadId || a.taskId)}
      <div class="detail-scroll">
        ${renderLiveEvents(a.threadId || a.taskId, a.status === 'running')}
        <div class="feed-inner">
          <article class="op-card">
            <div class="msg-head">
              <span class="msg-role">${t('Run summary')}</span>
              <span>${a.verificationPassed ? t('Verification passed') : esc(statusLabel(a.status))}</span>
            </div>
            <div class="msg-body">${renderMd(a.summary || t('No summary yet'))}</div>
            <div class="clean-row-meta" style="margin-top:10px">${esc(a.worktreePath)}${a.worktreeExists ? '' : t(' (worktree cleaned)')}</div>
          </article>

          ${a.changedFiles?.length ? `
            <div class="detail-section-title">${t('Changed files')} (${a.changedFiles.length})</div>
            ${a.changedFiles
              .map((f) => {
                const abs = a.worktreePath ? `${a.worktreePath.replace(/[\\/]+$/, '')}/${String(f).replace(/^[\\/]+/, '').replace(/\\/g, '/')}` : '';
                return `
                  <div class="git-row">
                    <span>${esc(f)}</span>
                    ${abs && a.worktreeExists ? `<button class="text-btn violet" data-open-file="${esc(abs)}">${t('Open')}</button>` : ''}
                  </div>`;
              })
              .join('')}
          ` : ''}

          ${a.risks?.length ? `
            <div class="detail-section-title">${t('Risks and open questions')}</div>
            <article class="msg-card">
              <div class="msg-body"><ul>${a.risks.map((r) => `<li>${esc(r)}</li>`).join('')}</ul></div>
            </article>
          ` : ''}
        </div>
      </div>
    </main>
  `;
}

function renderCollabDetailPane() {
  const b = selectedBinding();
  if (!b) {
    return `<main class="detail-pane"><div class="detail-empty"><button class="solid-btn" id="btnNewBindingEmpty">+ ${t('New collaboration binding')}</button></div></main>`;
  }
  const canSend = Boolean(state.capabilities?.message);
  const sendText = [t('Collaboration {changeKey}', { changeKey: b.changeKey }), t('Goal {goal}', { goal: b.goalTitle }),
    t('Owner {owner} · Status {status}', { owner: ownerLabel(b.ownerRole), status: statusLabel(b.status) }),
    `${t('Codex thread ID')} ${b.threadId || '-'}`, t('Notes {notes}', { notes: b.notes || '-' })].join('\n');

  return `
    <main class="detail-pane">
      <header class="doc-header">
        <div class="doc-title-row">
          <div class="doc-title">${esc(b.changeKey)}</div>
          <div class="doc-actions">
            ${b.threadId ? `<button class="text-btn tip-trigger tip-bottom-right" data-jump-thread="${esc(b.threadId)}" data-tip="${t('Open the linked Codex session')}">${t('Open thread')}</button>` : ''}
            ${canSend ? `<button class="text-btn violet tip-trigger tip-bottom-right" data-send-back="${esc(sendText)}" data-tip="${t('Send this binding to the current Antigravity chat')}">${t('Send to Chat')}</button>` : ''}
            <button class="text-btn tip-trigger tip-bottom-right" data-del-binding="${esc(b.id)}" data-tip="${t('Delete this collaboration binding')}">${t('Delete')}</button>
          </div>
        </div>
        <div class="doc-meta">
          <span class="plan-tag">${esc(ownerLabel(b.ownerRole))}</span>
          <span class="meta-sep">·</span><span>${esc(statusLabel(b.status))}</span>
          ${b.branch ? `<span class="meta-sep">·</span><span>${esc(b.branch)}</span>` : ''}
          ${b.threadId ? `<span class="meta-sep">·</span><span class="meta-mono">${esc(b.threadId.slice(0, 8))}</span>` : ''}
        </div>
      </header>
      <div class="detail-scroll">
        <div class="feed-inner">
          <article class="op-card">
            <div class="msg-head"><span class="msg-role">${t('Goal and scope')}</span></div>
            <div class="msg-body">${renderMd(b.goalTitle)}</div>
            ${b.notes ? `<div class="op-prompt" style="margin-top:10px;margin-bottom:0">${esc(b.notes)}</div>` : ''}
          </article>
          ${b.messages?.length ? `
            <div class="detail-section-title">${t('Handoffs')} (${b.messages.length})</div>
            ${b.messages
              .map(
                (m) => `
                <article class="msg-card">
                  <div class="msg-head">
                    <span class="msg-role">${esc(m.author)}</span>
                    <span>${esc(clockTime(m.createdAt))}</span>
                  </div>
                  <div class="msg-body">${renderMd(m.content)}</div>
                </article>`
              )
              .join('')}
          ` : ''}
        </div>
      </div>
    </main>
  `;
}

function effectiveUpdateStatus() {
  if (state.applyingUpdate) return 'updating';
  if (state.checkingUpdate) return 'checking';
  if (state.updateInfo?.restartRequired || state.updateInfo?.status === 'restart_required') return 'restart_required';
  if (state.updateError) return 'error';
  if (state.updateInfo?.hasUpdate || state.updateInfo?.status === 'update_available') return 'update_available';
  if (state.updateInfo?.status === 'up_to_date') return 'up_to_date';
  return 'idle';
}

function formatComponentList(components) {
  const list = Array.isArray(components) && components.length ? components : ['codex-console'];
  const labels = list.map((id) => {
    if (id === 'codex-console') return t('Console plugin');
    if (id === 'codex-auto-router') return t('Auto router');
    if (id === 'multi-agent-dispatch') return t('Dispatch skill');
    return id;
  });
  return labels.join(state.uiPrefs.locale === 'zh-CN' ? ' / ' : ', ');
}

function formatReleaseDate(iso) {
  if (!iso) return '';
  const m = String(iso).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : '';
}

function renderInlineNoteTokens(tokens) {
  return (tokens || []).map((tok) => {
    if (tok.type === 'strong') return `<strong>${esc(tok.text)}</strong>`;
    if (tok.type === 'code') return `<code class="rn-code">${esc(tok.text)}</code>`;
    return esc(tok.text);
  }).join('');
}

function renderReleaseNotesBlocks(rawNotes) {
  const blocks = parseReleaseNotes(rawNotes, state.uiPrefs.locale);
  if (!blocks.length) return '';
  return `<div class="rn-content">${blocks.map((block) => {
    if (block.type === 'heading') {
      return `<h4 class="rn-heading">${esc(block.text)}</h4>`;
    }
    if (block.type === 'list') {
      return `<ul class="rn-list">${block.items.map((tokens) => `<li>${renderInlineNoteTokens(tokens)}</li>`).join('')}</ul>`;
    }
    return `<p class="rn-para">${renderInlineNoteTokens(block.tokens)}</p>`;
  }).join('')}</div>`;
}

function renderUpdateCard() {
  const info = state.updateInfo;
  const status = effectiveUpdateStatus();
  const currentVersion = info?.currentVersion || APP_VERSION;
  const installedVersion = info?.installedVersion || currentVersion;
  const latestVersion = info?.latestVersion || '';
  const busy = state.checkingUpdate || state.applyingUpdate;
  const disabled = state.savingPrefs ? 'disabled' : '';
  const autoCheckUpdates = state.uiPrefs.autoCheckUpdates !== false;

  const pillMap = {
    updating: ['busy', t('Updating')],
    checking: ['busy', t('Checking')],
    restart_required: ['restart', t('Restart needed')],
    update_available: ['available', t('Update ready')],
    error: ['error', t('Check failed')],
    up_to_date: ['ok', t('Up to date')],
    idle: ['idle', t('Not checked')],
  };
  const [tone, pillLabel] = pillMap[status] || pillMap.idle;

  let summaryHtml = '';
  if (status === 'updating') {
    summaryHtml = `<p class="update-summary">${t('Downloading release and updating installed components…')}</p>`;
  } else if (status === 'checking') {
    summaryHtml = `<p class="update-summary">${t('Checking GitHub Releases…')}</p>`;
  } else if (status === 'restart_required') {
    summaryHtml = `<p class="update-summary">${t('Installed v{version}', { version: esc(installedVersion) })}</p>`;
  } else if (status === 'error') {
    summaryHtml = `<p class="update-summary error" role="alert">${esc(state.updateError)}</p>`;
  } else if (status === 'update_available') {
    const pubDate = formatReleaseDate(info?.publishedAt);
    summaryHtml = `<p class="update-summary">${pubDate
      ? t('Latest release v{version} · {date}', { version: esc(latestVersion), date: esc(pubDate) })
      : t('Latest release v{version}', { version: esc(latestVersion) })}</p>`;
  } else if (status === 'up_to_date') {
    const checkedRel = info?.checkedAtMs ? relTime(info.checkedAtMs) : '';
    summaryHtml = `<p class="update-summary">${checkedRel
      ? t('Up to date · Checked {time}', { time: esc(checkedRel) })
      : t('Already on the latest version')}</p>`;
  } else {
    summaryHtml = `<p class="update-summary">${t('Check GitHub Releases for newer plugin versions.')}</p>`;
  }

  const showCheckBtn = status !== 'restart_required';
  const showApplyBtn = status === 'update_available' || state.applyingUpdate;
  const hasNotes = Boolean(latestVersion && (info?.releaseNotes || info?.releaseUrl));
  const restartComponents = formatComponentList(info?.updatedComponents || info?.installedComponents);

  return `
    <section class="settings-card update-card status-${esc(status)}" aria-labelledby="updateCardHeading">
      <div class="settings-head update-head">
        <div class="update-identity">
          <h2 id="updateCardHeading">Antigravity Lead Codex</h2>
          <span class="update-version">v${esc(currentVersion)}</span>
        </div>
        <span class="update-pill tone-${esc(tone)}" id="updateStatusPill">${esc(pillLabel)}</span>
      </div>
      <div class="update-row">
        <div class="update-meta">${summaryHtml}</div>
        <div class="update-actions">
          ${showCheckBtn ? `<button type="button" class="outline-btn" id="btnCheckUpdate" ${busy ? 'disabled' : ''}>${state.checkingUpdate ? t('Checking…') : t('Check for updates')}</button>` : ''}
          ${showApplyBtn ? `<button type="button" class="solid-btn" id="btnApplyUpdate" ${busy ? 'disabled' : ''}>${state.applyingUpdate ? t('Updating…') : t('Update now')}</button>` : ''}
        </div>
      </div>
      ${status === 'restart_required' ? `
        <div class="update-restart-banner" id="updateRestartBanner" role="status">
          <strong>${info.reloadTriggered ? t('Update complete — reloading plugin service') : t('Update complete — restart required')}</strong>
          <p>${info.reloadTriggered
            ? t('Version v{version} has been installed ({components}). A live reload has been triggered — close and reopen this panel in a moment. If it still shows the old version, toggle the plugin off and on in Plugins or restart Antigravity.', { version: esc(installedVersion), components: esc(restartComponents) })
            : t('Version v{version} has been installed ({components}). Closing this side panel alone only refreshes the view and does not restart the background service. To load the new version, restart codex-console in MCP Servers settings, toggle the plugin off and on in Plugins, or restart Antigravity.', { version: esc(installedVersion), components: esc(restartComponents) })}</p>
        </div>` : ''}
      ${hasNotes ? `
        <details class="update-notes" id="updateNotesDetails" ${state.updateNotesOpen ? 'open' : ''}>
          <summary>${t('Release notes · v{version}', { version: esc(latestVersion) })}</summary>
          <div class="update-notes-body">
            ${info.releaseNotes ? renderReleaseNotesBlocks(info.releaseNotes) : ''}
            ${info.releaseUrl ? `<div class="update-notes-foot"><button type="button" class="text-btn violet" id="btnOpenRelease" data-url="${esc(info.releaseUrl)}">${t('View release on GitHub ↗')}</button></div>` : ''}
          </div>
        </details>` : ''}
      <div class="update-auto-row">
        <label class="setting-toggle">
          ${t('Check for updates automatically')}
          <input type="checkbox" role="switch" id="autoCheckUpdates" ${autoCheckUpdates ? 'checked' : ''} ${disabled}>
        </label>
        <p class="settings-hint">${t('Checks GitHub Releases at most once every 6 hours. Updates are only installed when you click Update now.')}</p>
      </div>
    </section>`;
}

function renderSettingsWorkspace() {
  const { uiStyle, catEnabled, catLinkTaskStatus, progressCardEnabled, traceDisplayMode, locale } = state.uiPrefs;
  const env = state.codexEnv;
  const modelSource = env && !env.models?.length ? t(' (default)') : '';
  const disabled = state.savingPrefs ? 'disabled' : '';
  const option = (attribute, value, label, selected) => `
    <button type="button" class="style-option" ${attribute}="${esc(value)}"
      aria-pressed="${selected === value}" ${disabled}>
      <span aria-hidden="true" class="style-swatch swatch-${esc(value)}"><i></i><i></i></span>
      ${esc(label)}
    </button>`;
  return `
    <main class="settings-scroll" aria-label="${t('Settings')}">
      <div class="settings-content">
        ${renderUpdateCard()}
        <section class="settings-card">
          <label class="setting-toggle" for="uiLocale">
            ${t('Language')}
            <select id="uiLocale" class="mode-select" ${disabled}>
              <option value="en" lang="en" ${locale === 'en' ? 'selected' : ''}>English</option>
              <option value="zh-CN" lang="zh-CN" ${locale === 'zh-CN' ? 'selected' : ''}>${translate('zh-CN', 'Chinese (Simplified)')}</option>
            </select>
          </label>
        </section>
        <section class="settings-card">
          <div class="settings-head">
            <h2>${t('Setup status')}</h2>
            <button type="button" class="text-btn violet" id="btnDetect" ${state.loadingSnapshot ? 'disabled' : ''}>${state.loadingSnapshot ? t('Checking…') : t('↻ Check again')}</button>
          </div>
          <p class="settings-route">Antigravity (Gemini) ⇄ OpenAI Codex</p>
          <dl class="readiness">
            <dt>Codex CLI</dt><dd>${!env ? t('Pending check') : env.available ? t('Detected') : t('Missing')}</dd>
            <dt>${t('Session database')}</dt><dd>${!env ? t('Pending check') : state.health?.dbError ? t('Read error') : state.health?.schemaWarning ? t('Incompatible schema') : state.connected ? t('Connected') : t('Missing')}</dd>
            <dt>${t('Flagship model')}</dt><dd>${esc(env?.flagshipModel || t('Pending check'))}${modelSource}</dd>
            <dt>${t('Fast model')}</dt><dd>${esc(env?.wideFastModel || t('Pending check'))}${modelSource}</dd>
          </dl>
          ${(state.health?.dbError || state.health?.schemaWarning) ? `<p class="settings-warn">${esc(state.health.dbError || state.health.schemaWarning)}</p>` : ''}
          <p class="settings-hint">${env && !env.models?.length ? t('Using built-in models.') : ''}${t('Model and reasoning effort are chosen based on task difficulty.')}</p>
        </section>
        <section class="settings-card">
          <h2>${t('Appearance')}</h2>
          <div class="style-options">
            ${option('data-style-option', 'minimal', t('Minimal (default)'), uiStyle)}
            ${option('data-style-option', 'glow', t('Glow'), uiStyle)}
          </div>
        </section>
        <section class="settings-card">
          <h2>${t('Activity display')}</h2>
          <label class="setting-toggle">
            ${t('Show the progress card')}
            <input type="checkbox" role="switch" id="progressCardEnabled" ${progressCardEnabled ? 'checked' : ''} ${disabled}>
          </label>
          <div class="style-options">
            ${option('data-trace-mode', 'grouped', t('Group traces (default)'), traceDisplayMode)}
            ${option('data-trace-mode', 'expanded', t('Show individual traces'), traceDisplayMode)}
          </div>
          <p class="settings-hint">${t('Group reasoning, commands, tool calls, and file edits, or show them individually. This setting is also available in Activity.')}</p>
        </section>
        <section class="settings-card">
          <h2>${t('Pixel cat')}</h2>
          <label class="setting-toggle">
            ${t('Show the pixel cat')}
            <input type="checkbox" role="switch" id="catEnabled" ${catEnabled ? 'checked' : ''} ${disabled}>
          </label>
          <label class="setting-toggle ${catEnabled ? '' : 'muted'}">
            ${t('Link to task status')}
            <input type="checkbox" role="switch" id="catLinkTaskStatus" aria-describedby="catLinkHint"
              ${catLinkTaskStatus ? 'checked' : ''} ${!catEnabled || state.savingPrefs ? 'disabled' : ''}>
          </label>
          <p class="settings-hint" id="catLinkHint">${t('Link the cat to running and blocked tasks. It sleeps during inactivity.')}</p>
        </section>
        <div class="settings-foot">
          <button type="button" class="text-btn violet" id="btnExportDiagnostics" ${state.exportingDiagnostics ? 'disabled' : ''}>${t(state.exportingDiagnostics ? 'Exporting…' : 'Export Diagnostics')}</button>
          <button type="button" class="text-btn" id="btnResetPrefs" ${disabled}>${t('Reset preferences')}</button>
        </div>
      </div>
    </main>`;
}

function renderModal() {
  if (!state.modal) return '';
  const task = selectedTask();

  if (state.modal === 'diagnostics') {
    return `
      <div class="modal-backdrop" data-close-modal="1">
        <div class="modal" role="dialog" aria-modal="true" aria-labelledby="diagnosticHeading">
          <div class="modal-head"><span id="diagnosticHeading">${t('Diagnostics bundle')}</span><button class="icon-btn" aria-label="${t('Close')}" data-close-modal="1">✕</button></div>
          <div class="field"><textarea id="diagnosticsJson" aria-label="${t('Diagnostics bundle')}" rows="12" readonly>${esc(state.diagnostics.text)}</textarea></div>
          <div class="modal-foot">
            <button type="button" class="text-btn" id="btnCopyDiagnostics">${t('Copy JSON')}</button>
            <button type="button" class="solid-btn" id="btnDownloadDiagnostics">${t('Download JSON')}</button>
          </div>
        </div>
      </div>`;
  }

  if (state.modal === 'spawn') {
    const cwd = task?.dispatchTask?.repoRoot || task?.cwd || state.runtime.cwd || '';
    return `
      <div class="modal-backdrop" data-close-modal="1">
        <form class="modal" id="spawnForm" role="dialog" aria-modal="true" aria-labelledby="spawnHeading">
          <div class="modal-head"><span id="spawnHeading">${t('New Codex subagent')}</span><button type="button" class="icon-btn" aria-label="${t('Close')}" data-close-modal="1">✕</button></div>
          <div class="field"><label for="mSpawnPrompt">${t('Task instructions')}</label><textarea id="mSpawnPrompt" rows="4" required></textarea></div>
          <div class="field"><label for="mSpawnCwd">${t('Working directory')}</label><input id="mSpawnCwd" value="${esc(cwd)}" placeholder="${t('Absolute repository path')}" required></div>
          <details class="spawn-options">
            <summary>${t('Advanced options')}</summary>
            <div class="field-grid-3">
              <div class="field"><label for="mSpawnQuality">${t('Quality')}</label><select id="mSpawnQuality"><option value="smart">${t('Smart')}</option><option value="max">${t('Max')}</option><option value="balanced">${t('Balanced')}</option></select></div>
              <div class="field"><label for="mSpawnDiff">${t('Difficulty')}</label><select id="mSpawnDiff"><option value="auto">${t('Auto')}</option><option value="low">${t('Low')}</option><option value="medium">${t('Medium')}</option><option value="hard">${t('Hard')}</option><option value="extreme">${t('Extreme')}</option></select></div>
              <div class="field"><label for="mSpawnIso">${t('Isolation')}</label><select id="mSpawnIso"><option value="worktree">${t('Worktree')}</option><option value="inplace">${t('In place')}</option></select></div>
            </div>
            <div class="field-grid-2">
              <div class="field"><label for="mSpawnTaskId">Task ID</label><input id="mSpawnTaskId"></div>
              <div class="field"><label for="mSpawnChange">${t('Change binding')}</label><input id="mSpawnChange"></div>
            </div>
            <div class="field">
              <label for="mSpawnApproval">${t('Approval policy')}</label>
              <select id="mSpawnApproval">
                <option value="on-failure" selected>${t('On failure (default)')}</option>
                <option value="on-request">${t('On request')}</option>
                <option value="never">${t('Never')}</option>
              </select>
            </div>
          </details>
          <div class="modal-foot"><button type="button" class="text-btn" data-close-modal="1">${t('Cancel')}</button><button type="submit" class="solid-btn" id="btnSubmitSpawn">${t('Start')}</button></div>
        </form>
      </div>`;
  }

  if (state.modal === 'readonly') {
    return `
      <div class="modal-backdrop" data-close-modal="1">
        <form class="modal" id="readonlyForm" role="dialog" aria-modal="true">
          <div class="modal-head"><span>${t('Read-only question')}</span><button type="button" class="icon-btn" aria-label="${t('Close')}" data-close-modal="1">✕</button></div>
          <div class="field"><textarea id="mReadonlyPrompt" rows="4" placeholder="${t('Ask a question about this context in a read-only fork…')}"></textarea></div>
          <div class="modal-foot"><button type="button" class="text-btn" data-close-modal="1">${t('Cancel')}</button><button type="submit" class="solid-btn" id="btnSubmitReadonly">${t('Ask')}</button></div>
        </form>
      </div>`;
  }

  if (state.modal === 'binding') {
    return `
      <div class="modal-backdrop" data-close-modal="1">
        <form class="modal" id="bindingForm" role="dialog" aria-modal="true">
          <div class="modal-head"><span>${t('New collaboration binding')}</span><button type="button" class="icon-btn" aria-label="${t('Close')}" data-close-modal="1">✕</button></div>
          <div class="field"><label>${t('Change key')}</label><input id="mBindKey" placeholder="change-01" /></div>
          <div class="field"><label>${t('Goal')}</label><input id="mBindGoal" placeholder="${t('Acceptance criteria')}" /></div>
          <div class="field-grid-2">
            <div class="field"><label>${t('Owner')}</label><select id="mBindOwner"><option value="codex">Codex</option><option value="antigravity">Antigravity</option><option value="shared">${t('Shared')}</option></select></div>
            <div class="field"><label>${t('Status')}</label><select id="mBindStatus"><option value="active">${statusLabel('active')}</option><option value="blocked">${statusLabel('blocked')}</option><option value="reviewing">${statusLabel('reviewing')}</option><option value="completed">${statusLabel('completed')}</option></select></div>
          </div>
          <div class="field"><label>${t('Codex thread ID')}</label><input id="mBindThread" value="${esc(task?.id || '')}" /></div>
          <div class="field"><label>${t('Notes')}</label><textarea id="mBindNotes" rows="2"></textarea></div>
          <div class="modal-foot"><button type="button" class="text-btn" data-close-modal="1">${t('Cancel')}</button><button type="submit" class="solid-btn" id="btnSubmitBinding">${t('Save')}</button></div>
        </form>
      </div>`;
  }

  if (state.modal === 'rename') {
    const target = state.tasks.find((item) => item.id === (state.renameThreadId || state.selectedThreadId)) || task;
    return `
      <div class="modal-backdrop" data-close-modal="1">
        <form class="modal" id="renameForm" role="dialog" aria-modal="true">
          <div class="modal-head"><span>${t('Rename task')}</span><button type="button" class="icon-btn" aria-label="${t('Close')}" data-close-modal="1">✕</button></div>
          <div class="field"><input id="mRenameInput" value="${esc(target?.customTitle || target?.title || '')}" /></div>
          <div class="modal-foot"><button type="button" class="text-btn" data-close-modal="1">${t('Cancel')}</button><button type="submit" class="solid-btn" id="btnSubmitRename">${t('Save')}</button></div>
        </form>
      </div>`;
  }
  return '';
}

function renderThreadMenu() {
  if (!state.openMenu?.threadId) return '';
  const target = state.tasks.find((item) => item.id === state.openMenu.threadId);
  if (!target) return '';
  const settled = Boolean(target.settled || target.status?.code === 'settled');
  const running = !settled && target.status?.code === 'running';
  const settleLabel = settled ? t('Reopen') : running ? t('Stop & settle') : t('Settle');
  const settleIcon = settled ? ICON_RESTORE : ICON_SETTLE;
  return `
    <div class="thread-menu" id="threadActionMenu" role="menu"
      style="top:${Number(state.openMenu.top) || 0}px;left:${Number(state.openMenu.left) || 0}px">
      <button type="button" class="thread-menu-item ${running ? 'warn' : ''}" role="menuitem" id="menuActionSettle" data-menu-action="settle" data-menu-thread="${esc(target.id)}">
        <span class="thread-menu-icon">${settleIcon}</span><span>${esc(settleLabel)}</span>
      </button>
      <button type="button" class="thread-menu-item" role="menuitem" id="menuActionRename" data-menu-action="rename" data-menu-thread="${esc(target.id)}">
        <span class="thread-menu-icon">${ICON_RENAME}</span><span>${t('Rename')}</span>
      </button>
      <button type="button" class="thread-menu-item" role="menuitem" id="menuActionCopyId" data-menu-action="copy_id" data-menu-thread="${esc(target.id)}">
        <span class="thread-menu-icon">${ICON_COPY}</span><span>${t('Copy session ID')}</span>
      </button>
    </div>`;
}

// ---------------- Main Render & Event Binding ----------------

function updateCat() {
  if (state.disposed) return;
  const slot = document?.getElementById('catSlot');
  if (!slot) return;
  if (!state.uiPrefs.catEnabled) {
    slot.replaceChildren();
    delete slot.dataset.key;
    clearTimeout(state.catReactionTimer);
    state.catReaction = null;
    state.catClickStreak = 0;
    state.lastCatClickMs = 0;
    state.catFreezeLeft = null;
    state.catPaceMode = null;
    return;
  }

  const { mode, label } = getCatState();
  const key = `${state.uiPrefs.locale}:${state.catReaction ? `${state.catReaction}-${state.catAnimSeq}` : mode}`;
  if (slot.dataset.key !== key) {
    slot.innerHTML = renderPixelCat({
      mode, label, locale: state.uiPrefs.locale, reaction: state.catReaction,
      freezeLeft: state.catFreezeLeft, freezeFlip: state.catFreezeFlip,
    });
    slot.dataset.key = key;
    if (!state.catReaction && state.catPaceMode === mode) {
      for (const animation of (slot.getAnimations?.({ subtree: true }) || [])) {
        animation.currentTime = state.catPaceTime;
      }
      state.catPaceMode = null;
    }
    slot.firstElementChild.addEventListener('click', reactToCatClick);
  }
  slot.firstElementChild.dataset.tip = label;
  slot.firstElementChild.setAttribute('aria-label', label);
}

function reactToCatClick(event) {
  const runway = event.currentTarget;
  const now = Date.now();
  if (!state.catReaction) {
    const walker = runway.querySelector('.cat-walker');
    const facing = runway.querySelector('.cat-facing');
    state.catFreezeLeft = parseFloat(getComputedStyle(walker).left);
    const transform = getComputedStyle(facing).transform;
    state.catFreezeFlip = transform && transform !== 'none' && new DOMMatrixReadOnly(transform).a < 0 ? -1 : 1;
    state.catPaceMode = getCatState().mode;
    state.catPaceTime = walker.getAnimations?.()[0]?.currentTime || 0;
  }
  if (!state.catClickStreak || now - state.lastCatClickMs > 2200) {
    state.catClickStreak = 0;
  }
  state.lastCatClickMs = now;
  const streak = ++state.catClickStreak;
  state.catReaction = streak === 1 ? 'hop' : streak <= 3 ? 'happy' : streak <= 5 ? 'shake' : 'angry';
  state.catAnimSeq++;
  state.lastCatWakeMs = now;
  clearTimeout(state.catReactionTimer);
  state.catReactionTimer = setTimeout(() => {
    state.catReaction = null;
    state.catClickStreak = 0;
    state.catFreezeLeft = null;
    updateCat();
  }, streak === 1 ? 1800 : 2200);

  const focused = document.activeElement === runway;
  updateCat();
  if (focused) document.getElementById('btnCatPet')?.focus({ preventScroll: true });
  if (streak === 1 && state.uiPrefs.catLinkTaskStatus) {
    const tasks = state.tasks.filter((t) => !t.isSubagent && !t.hidden);
    const active = tasks.find((t) => t.status.code === 'running' || t.runningOpsCount > 0) ||
      tasks.find((t) => t.status.code === 'blocked');
    if (active && (state.activeTab !== 'tasks' || state.selectedThreadId !== active.id)) {
      state.activeTab = 'tasks';
      loadThreadDetail(active.id, { silent: true });
      render();
    }
  }
}

function rememberTrace(el) {
  const { traceRow, traceGroup, traceEnd } = el.dataset;
  const open = traceRow ? state.openTraceRows : state.openTraceGroups;
  for (const key of [traceRow, traceGroup, traceEnd]) {
    if (!key) continue;
    if (el.open) open.add(key);
    else open.delete(key);
  }
}

function historyAnchor(feed) {
  const scroll = feed?.parentElement;
  if (!scroll?.scrollTop || feed.dataset.historyOrder !== String(state.historyNewestFirst)) return null;
  const top = scroll.getBoundingClientRect().top;
  const entry = Array.from(feed.children).find(el => el.getBoundingClientRect().bottom > top);
  const row = entry?.open && Array.from(entry.querySelectorAll('[data-trace-row]')).find(el => el.getBoundingClientRect().bottom > top);
  const anchor = row || entry;
  return anchor && { id: anchor.id, offset: anchor.getBoundingClientRect().top - top };
}

const regionMarkup = new WeakMap();
const sectionalRegions = new Set([
  'left-rail', 'detail-pane', 'detail-scroll', 'composer-zone', 'composer-card', 'search-wrap', 'rail-search-row',
]);

function setRegionHtml(region, html) {
  if (regionMarkup.get(region) === html) return false;
  regionMarkup.set(region, html);
  region.innerHTML = html;
  return true;
}

function sectionKey(node) {
  return node.id || node.classList[0] || node.localName;
}

function patchSections(region, next) {
  const existing = new Map(Array.from(region.children, node => [sectionKey(node), node]));
  let reference = region.firstElementChild;
  for (const incoming of Array.from(next.children)) {
    const key = sectionKey(incoming);
    const previous = existing.get(key);
    existing.delete(key);
    let node = previous;
    if (!previous) {
      node = incoming;
    } else if (incoming.outerHTML !== previous.outerHTML) {
      if (sectionalRegions.has(key)) {
        patchSections(previous, incoming);
      } else if (key === 'composerInput' || key === 'searchInput') {
        previous.placeholder = incoming.placeholder;
        if (previous.value !== incoming.value) previous.value = incoming.value;
      } else {
        node = incoming;
        previous.replaceWith(incoming);
        if (reference === previous) reference = incoming;
      }
    }
    if (node !== reference) region.insertBefore(node, reference);
    reference = node.nextElementSibling;
  }
  for (const node of existing.values()) node.remove();
}

function updateWorkspace(workspace, html) {
  if (regionMarkup.get(workspace) === html) return false;
  regionMarkup.set(workspace, html);
  const template = document.createElement('template');
  template.innerHTML = html;
  patchSections(workspace, template.content);
  return true;
}

function captureDiffOpen(root) {
  const panel = root.querySelector('[data-diff-thread]');
  const diff = state.diffs.get(panel?.dataset.diffThread);
  if (!diff) return;
  panel.querySelectorAll('[data-diff-file]').forEach(el => {
    if (el.open) diff.open.add(el.dataset.diffFile);
    else diff.open.delete(el.dataset.diffFile);
  });
}

let renderListeners;

function render() {
  if (state.disposed) return;
  const root = document?.getElementById('root');
  if (!root) return;
  if (!root.querySelector('.app-shell')) {
    root.innerHTML = `
      <div class="app-frame">
        <div class="app-shell">
          <header class="topbar">
            <nav class="nav-seg" aria-label="${t('Workspace')}"></nav>
            <div class="topbar-right"><span id="catSlot"></span><div class="topbar-tools"></div></div>
          </header>
          <div id="healthBannerSlot"></div>
          <div class="workspace"></div>
          <div id="menuSlot"></div>
          <div id="modalSlot"></div>
          <div id="toastSlot" aria-live="polite"></div>
        </div>
      </div>`;
  }
  const activeEl = document.activeElement;
  const activeId = activeEl?.id;
  const selStart = activeEl?.selectionStart;
  const selEnd = activeEl?.selectionEnd;
  const scrollSelectors = ['.task-list', '.detail-scroll', '.progress-steps', '.hidden-drawer-body', '.settings-scroll'];
  const scrollPositions = scrollSelectors.map((selector) => root.querySelector(selector)?.scrollTop || 0);
  const feed = root.querySelector('[data-history-order]');
  // A poll can replace the workspace before the browser delivers its queued toggle event.
  feed?.querySelectorAll('details').forEach(rememberTrace);
  captureDiffOpen(root);
  const openNotes = root.querySelector('#updateNotesDetails');
  if (openNotes) state.updateNotesOpen = openNotes.open;
  const workspace = root.querySelector('.workspace');
  const view = state.activeTab;
  const detailScope = view === 'tasks' ? JSON.stringify([state.selectedThreadId, state.detailSubTab])
    : view === 'subagents' ? selectedAgent()?.id || '' : view === 'collab' ? selectedBinding()?.id || '' : '';
  const sameView = workspace.dataset.view === view;
  const sameDetail = sameView && workspace.dataset.detailScope === detailScope;
  const anchor = sameDetail ? historyAnchor(feed) : null;
  workspace.dataset.view = view;
  workspace.dataset.detailScope = detailScope;

  document.documentElement.lang = state.uiPrefs.locale;
  document.documentElement.dataset.uiStyle = state.uiPrefs.uiStyle;
  root.querySelector('.app-shell').dataset.uiStyle = state.uiPrefs.uiStyle;

  const updStatus = effectiveUpdateStatus();
  const settingsDot = updStatus === 'restart_required' ? 'restart' : updStatus === 'update_available' ? 'available' : null;
  const settingsTip = updStatus === 'restart_required'
    ? t('Update installed — restart the plugin service')
    : updStatus === 'update_available' && state.updateInfo?.latestVersion
      ? t('New version v{version} available', { version: state.updateInfo.latestVersion })
      : '';
  const tabs = [
    ['tasks', t('Tasks'), state.stats.visibleThreads, null, ''],
    ['subagents', t('Subagents'), state.stats.managedCount, null, ''],
    ['collab', t('Collaboration'), state.stats.collabCount, null, ''],
    ['settings', t('Settings'), null, settingsDot, settingsTip],
  ];
  const nav = root.querySelector('.nav-seg');
  nav.setAttribute('aria-label', t('Workspace'));
  const navChanged = setRegionHtml(nav, tabs.map(([id, label, count, dot, tip]) => `
    <button class="nav-btn ${state.activeTab === id ? 'active' : ''}" id="tab-${id}" data-tab="${id}"
      ${tip ? `title="${esc(tip)}" aria-label="${esc(`${label} · ${tip}`)}"` : ''}
      ${state.activeTab === id ? 'aria-current="page"' : ''}>${label}${count != null ? `<span class="nav-num">${esc(count)}</span>` : ''}${dot ? `<span class="nav-dot ${esc(dot)}" aria-hidden="true"></span>` : ''}</button>
  `).join(''));
  updateCat();
  const toolsChanged = setRegionHtml(root.querySelector('.topbar-tools'), `
    ${renderQuotaWidget()}
    <button class="icon-btn tip-trigger tip-bottom-right" id="btnRefresh" aria-label="${t('Refresh')}" data-tip="${t('Refresh tasks and quota')}">${state.loadingSnapshot ? '·' : '↻'}</button>
    <button class="icon-btn accent tip-trigger tip-bottom-right" id="btnOpenSpawn" aria-label="${t('New Codex subagent')}" data-tip="${t('New Codex subagent')}">+</button>`);

  const healthMsg = state.health?.dbError || state.health?.schemaWarning || '';
  const bannerChanged = setRegionHtml(document.getElementById('healthBannerSlot'), healthMsg
      ? `<div class="schema-banner" role="alert"><span class="schema-banner-text">⚠ ${t('Codex database error')} · ${esc(healthMsg)}</span><button type="button" class="text-btn" id="btnRetryHealth">${t('Retry')}</button></div>`
      : '');

  let workspaceHtml;
  if (state.activeTab === 'settings') workspaceHtml = renderSettingsWorkspace();
  else if (state.activeTab === 'collab') workspaceHtml = renderCollabLeftRail() + renderCollabDetailPane();
  else if (state.activeTab === 'subagents') workspaceHtml = renderSubagentsLeftRail() + renderSubagentDetailPane();
  else workspaceHtml = renderTasksLeftRail() + renderTaskDetailPane();
  const workspaceChanged = updateWorkspace(workspace, workspaceHtml);

  const menuChanged = setRegionHtml(document.getElementById('menuSlot'), renderThreadMenu());
  const modalSlot = document.getElementById('modalSlot');
  if (modalSlot.dataset.modal !== (state.modal || '')) {
    modalSlot.dataset.modal = state.modal || '';
    modalSlot.innerHTML = renderModal();
    if (state.modal) bindModalEvents();
  }
  setRegionHtml(document.getElementById('toastSlot'), state.toast
    ? `<div class="toast ${esc(state.toast.kind)}">${esc(state.toast.text)}</div>` : '');
  if (navChanged || toolsChanged || bannerChanged || workspaceChanged || menuChanged) bindEvents();
  scrollSelectors.forEach((selector, i) => {
    const el = root.querySelector(selector);
    if (el) el.scrollTop = (sameDetail || (sameView && ['.task-list', '.hidden-drawer-body'].includes(selector))) ? scrollPositions[i] : 0;
  });
  const anchored = anchor && document.getElementById(anchor.id);
  if (anchored?.getClientRects().length) {
    const scroll = anchored.closest('.detail-scroll');
    scroll.scrollTop += anchored.getBoundingClientRect().top - scroll.getBoundingClientRect().top - anchor.offset;
  }
  if (activeId && document.activeElement !== activeEl) {
    const el = document.getElementById(activeId);
    el?.focus({ preventScroll: true });
    if (el && typeof selStart === 'number') el.setSelectionRange(selStart, selEnd);
  }
}

function bindEvents() {
  renderListeners?.abort();
  renderListeners = new AbortController();
  const listen = (node, event, handler, capture = false) =>
    node?.addEventListener(event, handler, { capture, signal: renderListeners.signal });
  listen(document.getElementById('btnRefresh'), 'click', () => {
    refreshSnapshot();
    refreshQuotaLive({ silent: true });
  });
  listen(document.getElementById('btnQuotaRing'), 'click', () => refreshQuotaLive());
  listen(document.getElementById('btnQuotaRefresh'), 'click', () => refreshQuotaLive());
  listen(document.getElementById('btnDetect'), 'click', () => refreshSnapshot());
  listen(document.getElementById('btnCheckUpdate'), 'click', () => checkPluginUpdates({ force: true, silent: false }));
  listen(document.getElementById('btnApplyUpdate'), 'click', () => applyPluginUpdate());
  listen(document.getElementById('btnOpenRelease'), 'click', (e) => openExternalUrl(e.currentTarget.dataset.url));
  listen(document.getElementById('updateNotesDetails'), 'toggle', (e) => {
    state.updateNotesOpen = e.currentTarget.open;
  });
  listen(document.getElementById('autoCheckUpdates'), 'change', (e) =>
    saveUiPrefs({ autoCheckUpdates: e.target.checked })
  );
  listen(document.getElementById('btnRetryHealth'), 'click', () => refreshSnapshot());
  document.querySelectorAll('[data-stop-op]').forEach((el) =>
    listen(el, 'click', () => stopRunningOp(el.dataset.stopOp))
  );
  document.querySelectorAll('[data-style-option]').forEach((el) =>
    listen(el, 'click', () => saveUiPrefs({ uiStyle: el.dataset.styleOption }))
  );
  document.querySelectorAll('[data-trace-mode]').forEach(el =>
    listen(el, 'click', () => saveUiPrefs({ traceDisplayMode: el.dataset.traceMode }))
  );
  listen(document.getElementById('progressCardEnabled'), 'change', e =>
    saveUiPrefs({ progressCardEnabled: e.target.checked })
  );
  listen(document.getElementById('catEnabled'), 'change', (e) =>
    saveUiPrefs({ catEnabled: e.target.checked })
  );
  listen(document.getElementById('catLinkTaskStatus'), 'change', (e) =>
    saveUiPrefs({ catLinkTaskStatus: e.target.checked })
  );
  listen(document.getElementById('btnResetPrefs'), 'click', () => saveUiPrefs({}, true));
  listen(document.getElementById('uiLocale'), 'change', event => saveUiPrefs({ locale: event.target.value }));
  listen(document.getElementById('btnExportDiagnostics'), 'click', exportDiagnostics);
  listen(document.getElementById('btnRefreshDiff'), 'click', () => loadDiff(state.selectedThreadId, { force: true }));
  listen(document.getElementById('btnSendReview'), 'click', () => {
    const task = selectedTask();
    const diff = state.diffs.get(task?.id);
    const patch = selectedPatch(diff?.result?.files || [], diff?.selected || new Set());
    if (patch) sendBack(t('Review selections for {task}', { task: task.title }) + '\n\n' + patch);
  });
  document.querySelectorAll('[data-review-selection]').forEach(el =>
    listen(el, 'change', () => {
      const diff = state.diffs.get(state.selectedThreadId);
      const key = el.dataset.reviewSelection;
      if (el.checked) diff.selected.add(key);
      else diff.selected.delete(key);
      render();
    })
  );
  document.querySelectorAll('[data-task-action]').forEach(el =>
    listen(el, 'click', () => runTaskAction(el.dataset.taskAction, el.dataset.taskThread))
  );
  listen(document.getElementById('btnConfirmCleanup'), 'click', event => {
    const isDirty = event.currentTarget.dataset.confirmDirty === '1';
    runTaskAction('clean', event.currentTarget.dataset.taskThread, true, isDirty);
  });
  listen(document.getElementById('btnCancelCleanup'), 'click', () => {
    state.pendingCleanup = null;
    render();
  });
  listen(document.querySelector('[data-diff-thread]'), 'toggle', event => {
    const details = event.target;
    if (!details?.dataset?.diffFile) return;
    const panel = details.closest('[data-diff-thread]');
    const threadId = panel?.dataset?.diffThread;
    const diff = state.diffs.get(threadId);
    if (!diff) return;
    if (details.open) {
      diff.open.add(details.dataset.diffFile);
      if (details.dataset.diffLazy === '1' && details.dataset.diffPath) {
        void loadFileDiff(threadId, details.dataset.diffPath);
      }
    } else {
      diff.open.delete(details.dataset.diffFile);
    }
  }, true);
  document.querySelectorAll('[data-finished-log]').forEach(el =>
    listen(el, 'toggle', () => {
      const id = el.dataset.finishedLog;
      if (el.open) state.openFinishedLogs.add(id);
      else state.openFinishedLogs.delete(id);
    })
  );


  const openSpawn = () => {
    state.modal = 'spawn';
    render();
  };
  listen(document.getElementById('btnOpenSpawn'), 'click', openSpawn);
  listen(document.getElementById('btnSpawnFromTab'), 'click', openSpawn);
  listen(document.getElementById('btnSpawnEmpty'), 'click', openSpawn);

  const openBinding = () => {
    state.modal = 'binding';
    render();
  };
  listen(document.getElementById('btnNewBinding'), 'click', openBinding);
  listen(document.getElementById('btnNewBindingEmpty'), 'click', openBinding);

  document.querySelectorAll('[data-tab]').forEach((el) =>
    listen(el, 'click', () => {
      state.activeTab = el.dataset.tab;
      state.pendingCleanup = null;
      state.openMenu = null;
      render();
      requestVisibleData();
    })
  );
  document.querySelectorAll('[data-subtab]').forEach((el) =>
    listen(el, 'click', () => {
      state.detailSubTab = el.dataset.subtab;
      render();
      requestVisibleData();
    })
  );

  listen(document.getElementById('searchInput'), 'input', (e) => {
    setSearchQuery(e.target.value);
    render();
  });
  listen(document.getElementById('btnToggleDesktop'), 'click', (event) => {
    state.showDesktopTasks = event.currentTarget.getAttribute('aria-expanded') !== 'true';
    render();
  });
  listen(document.getElementById('btnToggleHidden'), 'click', () => {
    state.showHiddenDrawer = !state.showHiddenDrawer;
    render();
  });
  listen(document.getElementById('btnToggleHistoryOrder'), 'click', () => {
    state.historyNewestFirst = !state.historyNewestFirst;
    render();
    const sc = document.querySelector('.detail-scroll');
    if (sc) sc.scrollTop = 0;
  });
  listen(document.getElementById('btnToggleTraceMode'), 'click', () => {
    saveUiPrefs({ traceDisplayMode: state.uiPrefs.traceDisplayMode === 'grouped' ? 'expanded' : 'grouped' });
  });
  listen(document.getElementById('btnToggleProgress'), 'click', e => {
    state.progressExpandedByThread.set(state.selectedThreadId, e.currentTarget.getAttribute('aria-expanded') !== 'true');
    render();
  });
  listen(document.querySelector('[data-history-order]'), 'toggle', e => {
    if (e.target.isConnected) rememberTrace(e.target);
  }, true);

  document.querySelectorAll('[data-select-thread]').forEach((el) =>
    listen(el, 'click', () => {
      state.openMenu = null;
      loadThreadDetail(el.dataset.selectThread);
    })
  );
  document.querySelectorAll('[data-select-agent]').forEach((el) =>
    listen(el, 'click', () => {
      state.selectedAgentId = el.dataset.selectAgent;
      state.pendingCleanup = null;
      render();
      requestVisibleData();
    })
  );
  document.querySelectorAll('[data-select-binding]').forEach((el) =>
    listen(el, 'click', () => {
      state.selectedBindingId = el.dataset.selectBinding;
      render();
    })
  );

  document.querySelectorAll('[data-pin-thread]').forEach((el) =>
    listen(el, 'click', (e) => {
      e.stopPropagation();
      state.openMenu = null;
      const pinned = el.dataset.pinned === '1';
      updateThreadPref(el.dataset.pinThread, { pinned: !pinned }, !pinned ? t('Pinned') : t('Unpinned'));
    })
  );
  document.querySelectorAll('[data-hide-thread]').forEach((el) =>
    listen(el, 'click', (e) => {
      e.stopPropagation();
      const isHidden = el.dataset.hidden === '1';
      state.openMenu = null;
      updateThreadPref(
        el.dataset.hideThread,
        { hidden: !isHidden },
        isHidden ? t('Restored from hidden tasks') : t('Moved to hidden tasks')
      );
    })
  );

  document.querySelectorAll('[data-thread-menu]').forEach((el) =>
    listen(el, 'click', (e) => {
      e.stopPropagation();
      const threadId = el.dataset.threadMenu;
      const source = el.dataset.menuSource || 'row';
      if (state.openMenu?.threadId === threadId && state.openMenu?.source === source) {
        state.openMenu = null;
        render();
        return;
      }
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth || 900;
      const vh = window.innerHeight || 700;
      const menuW = 168;
      const menuH = 114;
      const left = Math.max(8, Math.min(vw - menuW - 8, (rect.right || menuW + 8) - menuW));
      const top = rect.bottom + menuH + 10 > vh && rect.top - menuH - 6 > 8
        ? rect.top - menuH - 4
        : (rect.bottom || 40) + 4;
      state.openMenu = { threadId, source, top: Math.round(top), left: Math.round(left) };
      render();
    })
  );

  document.querySelectorAll('[data-menu-action]').forEach((el) =>
    listen(el, 'click', (e) => {
      e.stopPropagation();
      const action = el.dataset.menuAction;
      const threadId = el.dataset.menuThread;
      const target = state.tasks.find((item) => item.id === threadId);
      state.openMenu = null;
      if (!target) {
        render();
        return;
      }
      if (action === 'settle') {
        const nextSettled = !(target.settled || target.status?.code === 'settled');
        render();
        updateThreadPref(threadId, { settled: nextSettled }, nextSettled ? t('Settled') : t('Reopened'));
      } else if (action === 'rename') {
        state.renameThreadId = threadId;
        state.modal = 'rename';
        render();
      } else if (action === 'copy_id') {
        render();
        copyText(threadId);
      }
    })
  );

  if (state.openMenu) {
    listen(document, 'click', (e) => {
      if (!e.target?.closest?.('.thread-menu') && !e.target?.closest?.('[data-thread-menu]')) {
        state.openMenu = null;
        render();
      }
    });
    listen(document, 'keydown', (e) => {
      if (e.key === 'Escape') {
        state.openMenu = null;
        render();
      }
    });
    listen(document.querySelector('.task-list'), 'scroll', () => {
      state.openMenu = null;
      render();
    });
  }

  const task = selectedTask();
  listen(document.getElementById('btnDetailPin'), 'click', () => {
    if (task) updateThreadPref(task.id, { pinned: !task.pinned }, !task.pinned ? t('Pinned') : t('Unpinned'));
  });
  listen(document.getElementById('btnDetailHide'), 'click', () => {
    if (task) {
      updateThreadPref(
        task.id,
        { hidden: !task.hidden },
        task.hidden ? t('Restored from hidden tasks') : t('Moved to hidden tasks')
      );
    }
  });
  listen(document.getElementById('btnCopyThreadId'), 'click', () => task && copyText(task.id));
  listen(document.getElementById('btnRenameTask'), 'click', () => {
    state.renameThreadId = task?.id || null;
    state.modal = 'rename';
    render();
  });
  listen(document.getElementById('btnOpenReadonlyModal'), 'click', () => {
    state.modal = 'readonly';
    render();
  });
  const doDiag = () => task && triggerReadonly(task.id, '', 'diagnose_blocker');
  listen(document.getElementById('btnDiagnoseBlocker'), 'click', doDiag);
  listen(document.getElementById('btnEmptyDiagnose'), 'click', doDiag);

  const inp = document.getElementById('composerInput');
  listen(inp, 'input', (e) => {
    setComposerText(e.target.value, task?.id);
  });
  listen(inp, 'keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      sendComposer();
    }
  });
  listen(document.getElementById('composerMode'), 'change', (e) => {
    state.composerMode = e.target.value;
    render(); // refresh dynamic hover tooltip for the newly chosen mode
  });
  listen(document.getElementById('chkAllowDup'), 'change', (e) => {
    state.allowDuplicate = e.target.checked;
  });
  listen(document.getElementById('btnSendCodex'), 'click', sendComposer);

  document.querySelectorAll('[data-send-back]').forEach((el) =>
    listen(el, 'click', () => sendBack(el.dataset.sendBack))
  );
  document.querySelectorAll('[data-open-file]').forEach((el) =>
    listen(el, 'click', () => openFile(el.dataset.openFile))
  );
  document.querySelectorAll('[data-open-url]').forEach((el) =>
    listen(el, 'click', () => openExternalUrl(el.dataset.openUrl))
  );
  document.querySelectorAll('[data-jump-thread]').forEach((el) =>
    listen(el, 'click', () => {
      state.activeTab = 'tasks';
      loadThreadDetail(el.dataset.jumpThread);
    })
  );
  document.querySelectorAll('[data-del-binding]').forEach((el) =>
    listen(el, 'click', async () => {
      try {
        await callTool('manage_collab_binding', { action: 'delete', id: el.dataset.delBinding });
        if (state.selectedBindingId === el.dataset.delBinding) state.selectedBindingId = null;
        await refreshSnapshot({ silent: true });
        showToast(t('Binding deleted'));
      } catch (err) {
        showToast(err.message, 'error');
      }
    })
  );

}

let modalListeners;

function closeModal() {
  modalListeners?.abort();
  modalListeners = null;
  if (state.modal === 'diagnostics') state.diagnostics = null;
  state.renameThreadId = null;
  state.modal = null;
  render();
}

function bindModalEvents() {
  const task = selectedTask();
  modalListeners?.abort();
  modalListeners = new AbortController();
  const { signal } = modalListeners;
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.modal) {
      e.preventDefault();
      closeModal();
    }
  }, { signal });
  document.querySelectorAll('[data-close-modal]').forEach((el) =>
    el.addEventListener('click', (e) => {
      if (el.classList.contains('modal-backdrop') && e.target !== el) return;
      closeModal();
    }, { signal })
  );
  document.getElementById('btnCopyDiagnostics')?.addEventListener('click', () => copyText(state.diagnostics.text), { signal });
  document.getElementById('btnDownloadDiagnostics')?.addEventListener('click', () => {
    const { filename, text } = state.diagnostics;
    const anchor = document.createElement('a');
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    anchor.href = url;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, { signal });

  document.getElementById('spawnForm')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = event.currentTarget.querySelector('[type="submit"]');
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      const res = await callTool('spawn_codex_worker', {
        cwd: document.getElementById('mSpawnCwd')?.value?.trim(),
        prompt: document.getElementById('mSpawnPrompt')?.value?.trim(),
        quality: document.getElementById('mSpawnQuality')?.value,
        difficulty: document.getElementById('mSpawnDiff')?.value,
        isolation: document.getElementById('mSpawnIso')?.value,
        approvalPolicy: document.getElementById('mSpawnApproval')?.value || 'on-failure',
        taskId: document.getElementById('mSpawnTaskId')?.value?.trim() || undefined,
        changeKey: document.getElementById('mSpawnChange')?.value?.trim() || undefined,
      });
      if (res?.op?.meta?.taskId) state.selectedAgentId = res.op.meta.taskId;
      modalListeners?.abort();
      modalListeners = null;
      state.modal = null;
      state.activeTab = 'subagents';
      showToast(t('Subagent started'));
      await refreshSnapshot({ silent: true });
      if (res?.op?.id) pollOp(res.op.id, null);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      submit.disabled = false;
    }
  }, { signal });

  document.getElementById('readonlyForm')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = event.currentTarget.querySelector('[type="submit"]');
    if (submit?.disabled) return;
    const p = document.getElementById('mReadonlyPrompt')?.value?.trim();
    if (!p || !task) return;
    if (submit) submit.disabled = true;
    try {
      closeModal();
      await triggerReadonly(task.id, p, 'custom');
    } finally {
      if (submit) submit.disabled = false;
    }
  }, { signal });

  document.getElementById('bindingForm')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = event.currentTarget.querySelector('[type="submit"]');
    if (submit?.disabled) return;
    const changeKey = document.getElementById('mBindKey')?.value?.trim();
    if (!changeKey) return showToast(t('Enter a change key'), 'error');
    if (submit) submit.disabled = true;
    try {
      const res = await callTool('manage_collab_binding', {
        action: 'upsert',
        changeKey,
        goalTitle: document.getElementById('mBindGoal')?.value?.trim() || changeKey,
        ownerRole: document.getElementById('mBindOwner')?.value,
        status: document.getElementById('mBindStatus')?.value,
        threadId: document.getElementById('mBindThread')?.value?.trim() || undefined,
        notes: document.getElementById('mBindNotes')?.value?.trim() || '',
        repoPath: task?.cwd || undefined,
        branch: task?.branch || undefined,
      });
      if (res?.binding?.id) state.selectedBindingId = res.binding.id;
      modalListeners?.abort();
      modalListeners = null;
      state.modal = null;
      await refreshSnapshot({ silent: true });
      showToast(t('Binding saved'));
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (submit) submit.disabled = false;
    }
  }, { signal });

  document.getElementById('renameForm')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const targetId = state.renameThreadId || task?.id;
    if (!targetId) return;
    const target = state.tasks.find((item) => item.id === targetId) || task;
    const submit = event.currentTarget.querySelector('[type="submit"]');
    if (submit?.disabled) return;
    if (submit) submit.disabled = true;
    try {
      await updateThreadPref(
        targetId,
        { customTitle: document.getElementById('mRenameInput')?.value ?? '', ...(target?.pinned ? { pinned: true } : {}) },
        t('Renamed')
      );
      closeModal();
    } finally {
      if (submit) submit.disabled = false;
    }
  }, { signal });
}

// ---------------- Host Lifecycle ----------------

function requestVisibleData() {
  if (state.disposed) return;
  if (state.activeTab === 'tasks' && state.detailSubTab === 'git') {
    const detail = state.selectedDetail?.task?.id === state.selectedThreadId ? state.selectedDetail : null;
    if (!(detail?.git && !detail.git.isGit)) {
      const diff = state.diffs.get(state.selectedThreadId);
      if (!diff) void loadDiff(state.selectedThreadId);
    }
  }
  void refreshLiveEvents();
}

function scheduleAutoRefresh() {
  if (state.disposed) return;
  const active = selectedTask();
  const hot =
    state.stats.runningCount > 0 ||
    state.stats.runningOpsCount > 0 ||
    active?.status?.code === 'running';
  const ms = hot ? 4_000 : 12_000;
  if (state.autoRefreshTimer && state.lastPollMs === ms) return;
  if (state.autoRefreshTimer) clearInterval(state.autoRefreshTimer);
  state.lastPollMs = ms;
  state.autoRefreshTimer = setInterval(() => {
    if (!state.modal && !state.sendingMessage) refreshSnapshot({ silent: true });
  }, ms);
}

app.ontoolinput = () => {};

app.onteardown = () => {
  state.disposed = true;
  clearInterval(state.autoRefreshTimer);
  clearInterval(state.liveRefreshTimer);
  clearTimeout(state.catReactionTimer);
  clearTimeout(state.toastTimer);
  for (const [timer, resolve] of state.opPollTimers) {
    clearTimeout(timer);
    resolve();
  }
  state.opPollTimers.clear();
  modalListeners?.abort();
  renderListeners?.abort();
  return {};
};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  if (sc) {
    if (sc.initialTab) state.activeTab = sc.initialTab;
    if (sc.initialThreadId) state.selectedThreadId = sc.initialThreadId;
    if (sc.initialQuery) setSearchQuery(sc.initialQuery);
    if (sc.stats) state.stats = sc.stats;
    if (sc.connected !== undefined) state.connected = sc.connected;
  }
  refreshSnapshot();
};

app.onhostcontextchanged = (ctx) => {
  if (state.disposed) return;
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  await app.connect();
  if (state.disposed) return;
  window.matchMedia('(max-width: 640px)').addEventListener('change', render);
  state.capabilities = app.getHostCapabilities() || {};
  const ctx = app.getHostContext();
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  render();
  await refreshSnapshot();
  if (state.disposed) return;
  scheduleAutoRefresh();
  state.liveRefreshTimer = setInterval(refreshLiveEvents, 1000);
}

boot().catch((err) => {
  if (state.disposed) return;
  const root = document?.getElementById('root');
  if (root) root.innerHTML = `<div class="boot-loading">${esc(t('Could not connect to the host'))} · ${esc(err.message)}</div>`;
});
