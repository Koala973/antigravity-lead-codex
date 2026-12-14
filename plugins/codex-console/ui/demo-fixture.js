export function createDemoBackend({ initialLocale = 'en' } = {}) {
  const now = Date.now();
  const prefs = {
    locale: initialLocale,
    uiStyle: 'minimal',
    catEnabled: true,
    catLinkTaskStatus: true,
    progressCardEnabled: true,
    traceDisplayMode: 'grouped',
    autoCheckUpdates: true,
    defaultModel: 'gpt-5.4-codex',
    defaultEffort: 'high',
    fastMode: true,
    warmupMode: 'auto',
    idleTimeoutSec: 180,
    notifySound: false,
  };

  const primaryBridge = {
    connected: true,
    threadId: 'demo-thread-1',
    activeTurnId: 'turn-live-9',
    turnStatus: 'inProgress',
    plan: {
      turnId: 'turn-live-9',
      explanation: 'Verifying PKCE verifier rotation and token refresh lock',
      steps: [
        { step: 'Audit PKCE code verifier entropy', status: 'completed' },
        { step: 'Add single-flight refresh mutex', status: 'completed' },
        { step: 'Run OAuth integration suite', status: 'inProgress' },
        { step: 'Summarize verification output', status: 'pending' },
      ],
    },
    tokenUsage: {
      contextTokens: 112000,
      contextWindow: 200000,
      contextPercent: 56,
      inputTokens: 164000,
      cachedInputTokens: 145000,
      outputTokens: 6400,
      reasoningTokens: 2100,
      cacheHitRate: 88.4,
      lastCacheHitRate: 91.2,
      cacheDropWarning: false,
    },
    pendingApprovals: [
      {
        requestId: 'req-cmd-1',
        method: 'item/commandExecution/requestApproval',
        kind: 'command',
        threadId: 'demo-thread-1',
        turnId: 'turn-live-9',
        itemId: 'item-cmd-9',
        startedAtMs: now - 12_000,
        command: 'npm run test:auth -- --reporter=spec',
        cwd: '/workspace/acme-web',
        reason: 'Execute OAuth PKCE unit and integration suite in isolated worktree',
      },
    ],
    lastDeltaText: '',
    updatedAtMs: now,
  };

  const poolBridge = {
    connected: true,
    threadId: 'demo-thread-3',
    activeTurnId: 'turn-live-3',
    turnStatus: 'inProgress',
    pendingApprovals: [
      {
        requestId: 'req-ask-3',
        method: 'item/tool/call',
        kind: 'askBrain',
        threadId: 'demo-thread-3',
        turnId: 'turn-live-3',
        question: 'Should staging maxConnections target 32 or 64?',
        context: 'Staging Postgres currently caps connections at 40.',
        options: ['32', '64'],
      },
    ],
    lastDeltaText: '',
    updatedAtMs: now - 60_000,
  };

  const tasks = [
    {
      id: 'demo-thread-1',
      shortId: 'demo-t01',
      title: 'Implement OAuth PKCE & refresh queue',
      projectName: 'acme-web',
      cwd: '/workspace/acme-web',
      branch: 'agy-worker/oauth-pkce',
      model: 'gpt-5.4-codex',
      tokensUsed: 184200,
      durationSec: 215,
      updatedAtMs: now - 25_000,
      createdAtMs: now - 900_000,
      pinned: true,
      hidden: false,
      settled: false,
      isSubagent: false,
      isAgyDispatched: true,
      isManagedDispatch: true,
      changeKeys: ['feat-oauth-pkce'],
      latestReply: 'Added single-flight token refresh mutex; waiting for test suite approval.',
      status: { code: 'running', label: 'Running', tone: 'violet' },
      telemetry: primaryBridge.tokenUsage,
      liveBridge: primaryBridge,
      dispatchTask: {
        taskId: 'oauth-pkce',
        status: 'running',
        isolation: 'worktree',
        branch: 'agy-worker/oauth-pkce',
        repoRoot: '/workspace/acme-web',
        worktreePath: '/workspace/.worktrees/acme-web/oauth-pkce',
        worktreeExists: true,
        serviceTier: 'priority',
        warmup: { mode: 'auto', warmed: [{ path: 'node_modules', strategy: 'cow_clone' }] },
        brief: {
          files: ['src/auth/pkce.ts', 'tests/pkce.spec.ts'],
          verify: ['npm run test:auth'],
          contract: 'refreshSession(client: AuthClient): Promise<TokenPair>',
        },
      },
    },
    {
      id: 'demo-thread-2',
      shortId: 'demo-t02',
      title: 'Refactor billing ledger cache',
      projectName: 'acme-billing',
      cwd: '/workspace/acme-billing',
      branch: 'agy-worker/ledger-cache',
      model: 'gpt-5.4-codex',
      tokensUsed: 246800,
      durationSec: 340,
      updatedAtMs: now - 140_000,
      createdAtMs: now - 1_800_000,
      pinned: false,
      hidden: false,
      settled: false,
      isSubagent: false,
      isAgyDispatched: true,
      isManagedDispatch: true,
      changeKeys: ['perf-ledger-cache'],
      latestReply: 'Completed cache key compaction and passed all 42 ledger tests.',
      status: { code: 'exec_done', label: 'Completed', tone: 'green' },
      telemetry: {
        contextTokens: 158000,
        contextWindow: 200000,
        contextPercent: 79,
        inputTokens: 210000,
        cachedInputTokens: 86500,
        outputTokens: 8900,
        cacheHitRate: 41.2,
        lastCacheHitRate: 18.5,
        cacheDropWarning: true,
      },
      dispatchTask: {
        taskId: 'ledger-cache',
        status: 'completed',
        isolation: 'worktree',
        branch: 'agy-worker/ledger-cache',
        repoRoot: '/workspace/acme-billing',
        worktreePath: '/workspace/.worktrees/acme-billing/ledger-cache',
        worktreeExists: true,
        serviceTier: 'priority',
      },
    },
    {
      id: 'demo-thread-3',
      shortId: 'demo-t03',
      title: 'Migrate PostgreSQL pool timeouts',
      projectName: 'acme-api',
      cwd: '/workspace/acme-api',
      branch: 'agy-worker/pg-pool',
      model: 'gpt-5.3-codex-spark',
      tokensUsed: 96400,
      durationSec: 185,
      updatedAtMs: now - 420_000,
      createdAtMs: now - 3_600_000,
      pinned: false,
      hidden: false,
      settled: false,
      isSubagent: false,
      isAgyDispatched: true,
      isManagedDispatch: true,
      changeKeys: [],
      latestReply: 'Waiting for Brain: staging pool maxConnections decision (32 vs 64).',
      status: { code: 'blocked', label: 'Waiting for Brain', tone: 'warning', reason: 'waiting_brain' },
      telemetry: {
        contextTokens: 64000,
        contextWindow: 200000,
        contextPercent: 32,
        cacheHitRate: 92.1,
        lastCacheHitRate: 93.0,
        cacheDropWarning: false,
      },
      liveBridge: poolBridge,
      dispatchTask: {
        taskId: 'pg-pool',
        status: 'waiting_brain',
        isolation: 'worktree',
        branch: 'agy-worker/pg-pool',
        repoRoot: '/workspace/acme-api',
        worktreePath: '/workspace/.worktrees/acme-api/pg-pool',
        worktreeExists: true,
        pendingInteractions: poolBridge.pendingApprovals,
      },
    },
    {
      id: 'demo-thread-5',
      shortId: 'demo-t05',
      title: 'Harden webhook signature checks',
      projectName: 'acme-api',
      cwd: '/workspace/.worktrees/acme-api/webhook-sig',
      branch: 'agy-worker/webhook-sig',
      model: 'gpt-5.4-codex',
      tokensUsed: 96400,
      durationSec: 610,
      updatedAtMs: now - 2_700_000,
      createdAtMs: now - 3_400_000,
      pinned: false,
      hidden: false,
      settled: false,
      isSubagent: false,
      isAgyDispatched: true,
      isManagedDispatch: true,
      changeKeys: [],
      latestReply: 'Added constant-time signature comparison and replay window checks.',
      status: {
        code: 'failed', label: 'Verification failed', tone: 'danger', reason: 'verify_failed',
        detail: 'npm test -- tests/webhook.spec.ts',
      },
      dispatchTask: {
        taskId: 'webhook-sig',
        status: 'failed',
        isolation: 'worktree',
        branch: 'agy-worker/webhook-sig',
        repoRoot: '/workspace/acme-api',
        worktreePath: '/workspace/.worktrees/acme-api/webhook-sig',
        worktreeExists: true,
        exitCode: 1,
      },
    },
    {
      id: 'demo-thread-4',
      shortId: 'demo-t04',
      title: 'Polish onboarding copy & docs',
      projectName: 'acme-web',
      cwd: '/workspace/acme-web',
      branch: 'main',
      model: 'gpt-5.4-mini',
      tokensUsed: 38200,
      durationSec: 92,
      updatedAtMs: now - 4_200_000,
      createdAtMs: now - 5_400_000,
      pinned: false,
      hidden: false,
      settled: true,
      isSubagent: false,
      isAgyDispatched: false,
      isManagedDispatch: false,
      changeKeys: [],
      latestReply: 'Updated hero headline and quick-start install steps.',
      status: { code: 'settled', label: 'Settled', tone: 'muted' },
    },
    {
      id: 'demo-sub-1',
      shortId: 'sub-0001',
      title: 'Archimedes (security)',
      projectName: 'acme-web',
      cwd: '/workspace/acme-web',
      branch: 'agy-worker/oauth-pkce',
      model: 'gpt-5.4-codex',
      tokensUsed: 41200,
      durationSec: 78,
      updatedAtMs: now - 80_000,
      createdAtMs: now - 600_000,
      isSubagent: true,
      parentThreadId: 'demo-thread-1',
      changeKeys: [],
      status: { code: 'completed', label: 'Completed', tone: 'green' },
    },
    {
      id: 'demo-sub-2',
      shortId: 'sub-0002',
      title: 'Gauss (tests)',
      projectName: 'acme-web',
      cwd: '/workspace/acme-web',
      branch: 'agy-worker/oauth-pkce',
      model: 'gpt-5.3-codex-spark',
      tokensUsed: 29800,
      durationSec: 65,
      updatedAtMs: now - 35_000,
      createdAtMs: now - 500_000,
      isSubagent: true,
      parentThreadId: 'demo-thread-1',
      changeKeys: [],
      status: { code: 'running', label: 'Running', tone: 'violet' },
    },
  ];

  const managedAgents = [
    {
      id: 'oauth-pkce',
      taskId: 'oauth-pkce',
      threadId: 'demo-thread-1',
      title: 'Implement OAuth PKCE & refresh queue',
      projectName: 'acme-web',
      branch: 'agy-worker/oauth-pkce',
      model: 'gpt-5.4-codex',
      effort: 'high',
      difficulty: 'hard',
      isolation: 'worktree',
      status: 'running',
      worktreePath: '/workspace/.worktrees/acme-web/oauth-pkce',
      worktreeExists: true,
      tokensUsed: 184200,
      summary: 'Implemented PKCE verifier generator and single-flight refresh lock; running auth test suite.',
      changedFiles: ['src/auth/pkce.ts', 'tests/pkce.spec.ts'],
      risks: ['Confirm refresh token grace window with backend team'],
      verificationPassed: false,
    },
    {
      id: 'ledger-cache',
      taskId: 'ledger-cache',
      threadId: 'demo-thread-2',
      title: 'Refactor billing ledger cache',
      projectName: 'acme-billing',
      branch: 'agy-worker/ledger-cache',
      model: 'gpt-5.4-codex',
      effort: 'xhigh',
      difficulty: 'hard',
      isolation: 'worktree',
      status: 'completed',
      worktreePath: '/workspace/.worktrees/acme-billing/ledger-cache',
      worktreeExists: true,
      tokensUsed: 246800,
      summary: 'All 42 ledger cache tests passed; memory footprint reduced by 38%.',
      changedFiles: ['src/billing/cache.ts', 'tests/cache.spec.ts'],
      risks: [],
      verificationPassed: true,
    },
  ];

  const bindings = [
    {
      id: 'bnd-demo-1',
      changeKey: 'feat-oauth-pkce',
      goalTitle: 'Ship OAuth 2.0 PKCE login and single-flight token refresh',
      threadId: 'demo-thread-1',
      taskId: 'oauth-pkce',
      ownerRole: 'codex',
      status: 'active',
      branch: 'agy-worker/oauth-pkce',
      notes: 'Antigravity verified threat model; Codex implementing worktree tests.',
      messages: [
        { id: 'm1', author: 'antigravity', content: 'Approved PKCE S256 spec and refresh mutex boundary.', createdAt: now - 300_000 },
      ],
    },
  ];

  const days = [];
  const counts = [2, 4, 3, 6, 5, 4, 7];
  const toks = [420_000, 780_000, 510_000, 1_120_000, 860_000, 540_000, 990_000];
  for (let i = 6; i >= 0; i--) {
    const dt = new Date(now - i * 86_400_000);
    days.push({
      date: dt.toISOString().slice(0, 10),
      label: `${dt.getMonth() + 1}/${dt.getDate()}`,
      tasks: counts[6 - i],
      tokens: toks[6 - i],
    });
  }

  const analytics = {
    days,
    totalTokens7d: toks.reduce((a, b) => a + b, 0),
    avgCacheHitRate: 84.6,
    cacheDropCount: 1,
    avgDurationSec: 245,
    managedSuccessRate: 92.5,
    managedTotal: 14,
    topModels: [
      { model: 'gpt-5.4-codex', count: 18 },
      { model: 'gpt-5.3-codex-spark', count: 9 },
      { model: 'gpt-5.4-mini', count: 4 },
    ],
  };

  const quota = {
    available: true,
    source: 'live',
    planType: 'pro',
    resetCreditsAvailable: 2,
    credits: { hasCredits: true, unlimited: false, balance: '$18.40' },
    windows: [
      { key: '5h', label: '5-hour quota', shortLabel: '5h', windowMinutes: 300, usedPercent: 24, remainingPercent: 76, resetsAtMs: now + 2.5 * 3600_000 },
      { key: 'weekly', label: 'Weekly quota (7 days)', shortLabel: '7d', windowMinutes: 10080, usedPercent: 16, remainingPercent: 84, resetsAtMs: now + 4 * 86400_000 },
    ],
    bottleneck: { key: '5h', label: '5-hour quota', shortLabel: '5h', windowMinutes: 300, usedPercent: 24, remainingPercent: 76, resetsAtMs: now + 2.5 * 3600_000 },
    updatedAtMs: now - 10_000,
  };

  const demoDiffFiles = [
    {
      path: 'src/auth/pkce.ts',
      xy: 'M',
      absPath: '/workspace/acme-web/src/auth/pkce.ts',
      binary: false,
      truncated: false,
      patch: [
        'diff --git a/src/auth/pkce.ts b/src/auth/pkce.ts',
        '--- a/src/auth/pkce.ts',
        '+++ b/src/auth/pkce.ts',
        '@@ -14,7 +14,11 @@ export async function refreshSession(client: AuthClient) {',
        '   if (inFlightRefresh) {',
        '     return inFlightRefresh;',
        '   }',
        '-  const token = await client.postRefresh();',
        '-  return token;',
        '+  inFlightRefresh = client.postRefresh({ method: "S256" }).finally(() => {',
        '+    inFlightRefresh = null;',
        '+  });',
        '+  return inFlightRefresh;',
        ' }',
      ].join('\n'),
    },
    {
      path: 'tests/pkce.spec.ts',
      xy: 'A',
      absPath: '/workspace/acme-web/tests/pkce.spec.ts',
      binary: false,
      truncated: false,
      patch: [
        'diff --git a/tests/pkce.spec.ts b/tests/pkce.spec.ts',
        '--- /dev/null',
        '+++ b/tests/pkce.spec.ts',
        '@@ -0,0 +1,6 @@',
        '+import { refreshSession } from "../src/auth/pkce";',
        '+test("deduplicates concurrent refreshes", async () => {',
        '+  const [a, b] = await Promise.all([refreshSession(mock), refreshSession(mock)]);',
        '+  expect(a).toBe(b);',
        '+});',
      ].join('\n'),
    },
  ];

  let demoPorts = [
    { pid: 48210, port: 5173, host: '127.0.0.1', command: 'node vite --port 5173', cwd: '/workspace/acme-web' },
  ];

  const messagesByThread = new Map([
    ['demo-thread-1', [
      { id: 'u1', type: 'userMessage', turnId: 't1', text: 'Implement OAuth PKCE S256 and make concurrent token refreshes single-flight.', createdAtMs: now - 420_000 },
      { id: 'r1', type: 'reasoning', turnId: 't1', text: 'Inspecting existing token storage and refresh race conditions across tabs.', createdAtMs: now - 390_000 },
      { id: 'c1', type: 'commandExecution', turnId: 't1', text: '$ git status --short [completed]', createdAtMs: now - 350_000 },
      { id: 'f1', type: 'fileChange', turnId: 't1', text: 'update: src/auth/pkce.ts, add: tests/pkce.spec.ts', createdAtMs: now - 120_000 },
      { id: 'a1', type: 'agentMessage', phase: 'commentary', turnId: 't1', text: 'Implemented `inFlightRefresh` single-flight mutex in :codex-file-citation{path="/workspace/acme-web/src/auth/pkce.ts" artifact_kind="code" purpose="output"} and added concurrency specs in `tests/pkce.spec.ts`. Requesting approval to run the OAuth test suite.', createdAtMs: now - 25_000 },
    ]],
    ['demo-thread-2', [
      { id: 'u2', type: 'userMessage', turnId: 't2', text: 'Compact billing ledger cache keys and verify memory bounds.', createdAtMs: now - 600_000 },
      { id: 'a2', type: 'agentMessage', phase: 'final', turnId: 't2', text: 'All 42 billing ledger tests passed. Peak RSS dropped by 38%. Ready for merge or PR.', createdAtMs: now - 140_000 },
    ]],
    ['demo-thread-3', [
      { id: 'u3', type: 'userMessage', turnId: 't3', text: 'Tune PostgreSQL connection pool timeouts for staging.', createdAtMs: now - 900_000 },
      { id: 'a3', type: 'agentMessage', phase: 'commentary', turnId: 't3', text: 'Blocked: staging Postgres currently caps connections at 40; confirm whether `maxConnections` should target 32 or 64 before updating Terraform.', createdAtMs: now - 420_000 },
    ]],
  ]);

  const opsByThread = new Map([
    ['demo-thread-1', [
      {
        id: 'op-demo-rev',
        threadId: 'demo-thread-1',
        opType: 'dispatch_review',
        prompt: 'Adversarial review of workspace changes.',
        status: 'succeeded',
        startedAt: now - 180_000,
        outputText: '- **Medium**: Clear `inFlightRefresh` in `.finally()` so rejected refreshes never wedge future callers (fixed).\n- **Low**: Add timeout abort signal to `postRefresh()`.',
      },
    ]],
  ]);

  return {
    initialPorts: { 'demo-thread-1': [...demoPorts] },
    initialComments: {
      'demo-thread-1': [
        {
          id: 'cmt-demo-1',
          filePath: 'src/auth/pkce.ts',
          lineNo: 17,
          side: 'new',
          lineText: '+  inFlightRefresh = client.postRefresh({ method: "S256" }).finally(() => {',
          text: 'Pass an AbortSignal timeout here so hung requests release the mutex.',
        },
      ],
    },
    async handleTool(name, args = {}) {
      if (name === 'console_snapshot') {
        const visible = tasks.filter(t => !t.isSubagent && !t.hidden);
        return {
          connected: true,
          health: { stateDbExists: true },
          stats: {
            totalThreads: tasks.length,
            loadedThreads: tasks.length,
            visibleThreads: visible.length,
            agyCount: visible.filter(t => t.isAgyDispatched).length,
            execCount: visible.filter(t => t.isManagedDispatch).length,
            runningCount: visible.filter(t => t.status.code === 'running').length,
            goalBlockedCount: visible.filter(t => t.status.code === 'blocked').length,
            goalActiveCount: 0,
            pinnedCount: visible.filter(t => t.pinned).length,
            managedCount: managedAgents.length,
            subagentThreadCount: tasks.filter(t => t.isSubagent).length,
            collabCount: bindings.length,
            runningOpsCount: 0,
          },
          tasks,
          managedAgents,
          bindings,
          analytics,
          quota,
          uiPrefs: { ...prefs },
          codexEnv: {
            available: true,
            binPath: '/usr/local/bin/codex',
            flagshipModel: 'gpt-5.4-codex',
            wideFastModel: 'gpt-5.3-codex-spark',
            models: [{ slug: 'gpt-5.4-codex' }, { slug: 'gpt-5.3-codex-spark' }, { slug: 'gpt-5.4-mini' }],
          },
          updateInfo: {
            status: 'up_to_date',
            currentVersion: '2.1.0',
            installedVersion: '2.1.0',
            latestVersion: '2.1.0',
            hasUpdate: false,
            restartRequired: false,
            checkedAtMs: now - 300_000,
          },
          runtime: { cwd: '/workspace/acme-web', dispatchAvailable: true, activeOpsCount: 1, maxConcurrentOps: 4 },
        };
      }
      if (name === 'get_codex_task_detail') {
        const task = tasks.find(t => t.id === args.threadId) || tasks[0];
        const childThreads = tasks.filter(t => t.parentThreadId === task.id);
        return {
          task,
          liveBridge: task.id === 'demo-thread-1' ? primaryBridge : task.id === 'demo-thread-3' ? poolBridge : null,
          messages: messagesByThread.get(task.id) || [],
          ops: opsByThread.get(task.id) || [],
          bindings: bindings.filter(b => b.threadId === task.id),
          childThreads,
          progress: {
            statusCode: task.status.code,
            statusLabel: task.status.label,
            statusTone: task.status.tone,
            statusDetail: task.status.detail || '',
            summary: task.latestReply || task.title,
            currentAction: task.id === 'demo-thread-1' ? 'Waiting for test command approval' : null,
            completedSteps: task.id === 'demo-thread-1' ? 2 : 3,
            totalSteps: task.id === 'demo-thread-1' ? 4 : 3,
            steps: task.id === 'demo-thread-1'
              ? [
                  { title: 'Audit PKCE code verifier entropy', status: 'done' },
                  { title: 'Add single-flight refresh mutex', status: 'done' },
                  { title: 'Run OAuth integration suite', status: 'in_progress' },
                  { title: 'Summarize verification output', status: 'pending' },
                ]
              : [],
          },
          git: {
            isGit: true,
            branch: task.branch || 'main',
            hasBlackboard: false,
            blackboardPath: null,
            files: task.id === 'demo-thread-1' ? demoDiffFiles.map(f => ({ file: f.path, xy: f.xy, absPath: f.absPath })) : [],
            totalFiles: task.id === 'demo-thread-1' ? demoDiffFiles.length : 0,
          },
        };
      }
      if (name === 'console_diff') {
        return { files: demoDiffFiles, totalFiles: demoDiffFiles.length, truncated: false };
      }
      if (name === 'console_events') {
        return {
          cursor: { offset: 120, stamp: 'a'.repeat(24), skipping: false },
          events: [
            { type: 'turn.started', text: 'Worktree warmed via cow_clone (node_modules)' },
            { type: 'item.completed', text: 'Updated src/auth/pkce.ts with single-flight refresh mutex' },
          ],
          reset: false,
          hasMore: false,
        };
      }
      if (name === 'console_ui_prefs') {
        if (args.action === 'save' && args.prefs) Object.assign(prefs, args.prefs);
        return { uiPrefs: { ...prefs } };
      }
      if (name === 'console_respond_approval') {
        const reqId = String(args.requestId);
        if (poolBridge.pendingApprovals.some(item => item.requestId === reqId)) {
          poolBridge.pendingApprovals = poolBridge.pendingApprovals.filter(item => item.requestId !== reqId);
          const poolTask = tasks.find(t => t.id === 'demo-thread-3');
          if (poolTask) {
            poolTask.status = { code: 'running', label: 'Running', tone: 'violet' };
            if (poolTask.dispatchTask) {
              poolTask.dispatchTask.status = 'running';
              poolTask.dispatchTask.pendingInteractions = [];
            }
            poolTask.latestReply = `Received Brain answer (${args.answer || '32'}); updating staging pool config.`;
          }
          const list = messagesByThread.get('demo-thread-3') || [];
          list.push({ id: `m-${Date.now()}`, type: 'userMessage', turnId: 't3', text: String(args.answer || '32'), createdAtMs: Date.now() });
          messagesByThread.set('demo-thread-3', list);
          return { responded: true, liveBridge: poolBridge };
        }
        primaryBridge.pendingApprovals = primaryBridge.pendingApprovals.filter(item => item.requestId !== reqId);
        return { responded: true, liveBridge: primaryBridge };
      }
      if (name === 'console_interrupt_turn') {
        primaryBridge.activeTurnId = null;
        primaryBridge.turnStatus = 'interrupted';
        primaryBridge.pendingApprovals = [];
        return { interrupted: true, threadId: args.threadId, liveBridge: primaryBridge };
      }
      if (name === 'console_steer_turn' || name === 'send_codex_message') {
        const list = messagesByThread.get(args.threadId) || [];
        list.push({ id: `m-${Date.now()}`, type: 'userMessage', turnId: 'live', text: args.input || args.message, createdAtMs: Date.now() });
        messagesByThread.set(args.threadId, list);
        return { steered: args.mode === 'steer' || name === 'console_steer_turn', liveBridge: primaryBridge, op: { id: 'op-demo', status: 'succeeded' } };
      }
      if (name === 'console_list_ports') {
        return { cwd: '/workspace/acme-web', ports: [...demoPorts] };
      }
      if (name === 'console_stop_port') {
        demoPorts = demoPorts.filter(p => p.pid !== args.pid);
        return { stopped: true, pid: args.pid };
      }
      if (name === 'console_revert_file') {
        return { reverted: true, filePath: args.filePath };
      }
      if (name === 'console_merge_branch') {
        return { merged: true, branch: 'agy-worker/oauth-pkce', targetBranch: 'main' };
      }
      if (name === 'console_create_pr') {
        return { created: true, url: 'https://github.com/example/acme-web/pull/128' };
      }
      if (name === 'console_review' || name === 'ask_codex_readonly') {
        return { op: { id: 'op-demo-new', status: 'succeeded', outputText: 'Demo review completed cleanly.' } };
      }
      if (name === 'console_refresh_quota') {
        return { quota: { ...quota, updatedAtMs: Date.now() } };
      }
      if (name === 'console_toggle_pin' && args.threadIds) {
        for (const target of tasks.filter(t => args.threadIds.includes(t.id))) {
          if (args.hidden !== undefined) target.hidden = args.hidden;
          if (args.settled !== undefined) {
            target.settled = args.settled;
            target.status = args.settled ? { code: 'settled', label: 'Settled', tone: 'muted' } : { code: 'idle', label: 'Ready', tone: 'muted' };
          }
        }
        return { updatedCount: args.threadIds.length, stoppedCount: 0 };
      }
      if (name === 'console_toggle_pin') {
        const target = tasks.find(t => t.id === args.threadId);
        if (target) {
          if (args.pinned !== undefined) target.pinned = args.pinned;
          if (args.hidden !== undefined) target.hidden = args.hidden;
          if (args.settled !== undefined) {
            target.settled = args.settled;
            target.status = args.settled ? { code: 'settled', label: 'Settled', tone: 'muted' } : { code: 'idle', label: 'Ready', tone: 'muted' };
          }
          if (args.customTitle !== undefined) target.title = args.customTitle || target.title;
        }
        return { pref: args };
      }
      return {};
    },
  };
}
