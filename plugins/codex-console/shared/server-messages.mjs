import { AsyncLocalStorage } from 'node:async_hooks';
import { DEFAULT_LOCALE, normalizeLocale, translate } from './i18n.mjs';
import serverZh from './server-zh.mjs';

const requestLocale = new AsyncLocalStorage();

export function currentLocale() {
  return requestLocale.getStore() ?? DEFAULT_LOCALE;
}

export function withLocale(locale, handler) {
  return requestLocale.run(normalizeLocale(locale), handler);
}

export function localeMessage(locale, english, ...values) {
  const parameters = values.length ? values : undefined;
  if (locale === 'zh-CN' && Object.hasOwn(serverZh, english)) {
    return translate(DEFAULT_LOCALE, serverZh[english], parameters);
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
