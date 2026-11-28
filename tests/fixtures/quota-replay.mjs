import { createInterface } from 'node:readline';

const mode = process.env.QUOTA_REPLAY;
let phase = 'initialize';
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.method !== phase) process.exit(2);
  if (phase === 'initialize') {
    if (message.id !== 1 || message.params.clientInfo.version !== 'test-client') process.exit(3);
    if (mode === 'exit') break;
    if (mode === 'timeout') continue;
    process.stdout.write('not json\n{"id":2,"result":{}}\n{"id":1,"result":{}}\n');
    phase = 'initialized';
  } else if (phase === 'initialized') {
    if ('id' in message) process.exit(4);
    phase = 'account/rateLimits/read';
  } else {
    if (message.id !== 2) process.exit(5);
    const limits = { primary: { usedPercent: 15.2, windowDurationMins: 300 }, secondary: { usedPercent: 80, windowDurationMins: 10080, resetsAt: 1234 } };
    const result = mode === 'map' ? { rateLimitsByLimitId: { codex: limits } } : { rateLimits: limits };
    const reply = mode === 'error' ? { id: 2, error: { code: -1 } } : { id: 2, result };
    process.stdout.write('{"method":"notice"}\n' + JSON.stringify(reply).slice(0, 9));
    await new Promise(resolve => setImmediate(resolve));
    process.stdout.write(JSON.stringify(reply).slice(9) + '\n');
    break;
  }
}
