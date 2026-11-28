export function safeGitArgs([command, ...args], globalArgs = []) {
  const diffGuards = command === 'diff' || command === 'show' ? ['--no-ext-diff', '--no-textconv'] : [];
  return [...globalArgs, '-c', 'core.fsmonitor=false', command, ...diffGuards, ...args];
}
