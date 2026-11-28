import { z } from 'zod';

export const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
export const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const capability = z.string().regex(/^[A-Za-z0-9_-]{43,128}$/);
export const runId = z.string().regex(/^[0-9a-f]{32}$/);
export const target = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('browser'), origin: z.string().max(512),
    paths: z.array(z.string().max(512)).max(32).default(['/']),
  }).strict(),
  z.object({ type: z.literal('desktop'), appId: id }).strict(),
]);
const text = z.string().trim().min(1).max(500);
const requestId = z.string().uuid();
const leaseToken = z.string().uuid();
const requestedLease = z.number().int().min(15).max(600).default(120);
const lease = { requestId, headSha: sha, leaseToken };
const source = z.object({ requestId }).strict();
const stepNumber = z.number().int().min(1).max(20);
const reason = z.enum(['login', 'two_factor', 'payment', 'irreversible', 'sensitive']);
export const operatorConfirmation = z.object({ ...source.shape, headSha: sha, step: stepNumber }).strict();
export const dispatchGrant = z.object({
  taskId: id, runId, timeoutSeconds: z.number().int().min(1).max(3600),
}).strict();
export const dispatchRevoke = dispatchGrant.omit({ timeoutSeconds: true });

export const workerTools = {
  cu_request_verify: {
    description: 'Request normal local UI verification of a committed managed Codex worktree.',
    schema: z.object({
      headSha: sha,
      targetType: z.enum(['browser', 'desktop']),
      baseUrl: z.string().max(512).optional(),
      appId: id.optional(),
      steps: z.array(z.discriminatedUnion('action', [
        z.object({ action: z.literal('navigate'), path: z.string().max(512) }).strict(),
        z.object({ action: z.enum(['observe', 'interact', 'manual']), instruction: text }).strict(),
      ])).min(1).max(20),
      assertions: z.array(text).min(1).max(20),
      idempotencyKey: id,
    }).strict(),
  },
  cu_get_status: {
    description: 'Read the verification state for your assigned task. If pending, the worker can exit with blocked_waiting_cu.',
    schema: source,
  },
  cu_cancel_request: {
    description: 'Cancel an outstanding UI verification request for your assigned task.',
    schema: source,
  },
};

const provenance = {
  ...source.shape, headSha: sha, captureId: requestId, capturedAt: z.number().int().positive(), step: stepNumber,
};
const evidence = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('screenshot'),
    ...provenance,
    pngBase64: z.string().min(12).max(2_796_204),
  }).strict(),
  z.object({
    kind: z.enum(['ax_tree', 'dom', 'console_log']),
    ...provenance,
    text: z.string().trim().min(1).max(16_384),
  }).strict(),
]);

export const hostTools = {
  cu_claim_pending: {
    description: 'Claim a local UI check, start or renew its verification lease, or resume after the user completes a sensitive action.',
    inputSchema: z.object({
      action: z.enum(['claim', 'start', 'renew', 'resume_waiting']),
      requestId: requestId.optional(), headSha: sha.optional(), leaseToken: leaseToken.optional(),
      leaseSeconds: requestedLease, confirmationReceipt: capability.optional(),
    }).strict(),
    schema: z.discriminatedUnion('action', [
      z.object({ action: z.literal('claim'), leaseSeconds: requestedLease }).strict(),
      z.object({ action: z.enum(['start', 'renew']), ...lease, leaseSeconds: requestedLease }).strict(),
      z.object({
        action: z.literal('resume_waiting'), ...source.shape, headSha: sha,
        confirmationReceipt: capability, leaseSeconds: requestedLease,
      }).strict(),
    ]),
  },
  cu_submit_evidence: {
    description: 'Record a local UI verification result or pause before login, 2FA, payments or an irreversible action. Capture no evidence during a pause.',
    inputSchema: z.object({
      ...lease, outcome: z.enum(['waiting_user', 'passed', 'failed']),
      reason: reason.optional(), step: stepNumber.optional(),
      assertionResults: z.array(z.literal(true)).min(1).max(20).optional(),
      failedStep: stepNumber.optional(),
      summary: text.optional(), evidence: z.array(evidence).max(4).optional(),
    }).strict(),
    schema: z.discriminatedUnion('outcome', [
      z.object({
        outcome: z.literal('waiting_user'), ...lease,
        reason, step: stepNumber,
      }).strict(),
      z.object({
        outcome: z.literal('passed'), ...lease,
        assertionResults: z.array(z.literal(true)).min(1).max(20),
        evidence: z.array(evidence).max(4),
      }).strict(),
      z.object({
        outcome: z.literal('failed'), ...lease,
        failedStep: stepNumber,
        summary: text,
        evidence: z.array(evidence).max(4),
      }).strict(),
    ]),
  },
};

export class CuError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function parseToolArgs(definition, args) {
  const result = definition.schema.safeParse(args);
  if (!result.success) throw new CuError('invalid_arguments', 'Invalid CU tool arguments.');
  return result.data;
}

export function cuToolResult(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
}

export function cuToolError(error) {
  const known = error instanceof CuError;
  const code = known ? error.code : 'bridge_error';
  const message = known ? error.message : 'The CU Bridge operation failed.';
  return { isError: true, ...cuToolResult({ code, message }) };
}

export function registerCuTools(server, tools, handle) {
  for (const [name, definition] of Object.entries(tools)) {
    const inputSchema = definition.inputSchema ?? definition.schema;
    server.registerTool(name, { description: definition.description, inputSchema }, async args => {
      try {
        return cuToolResult(await handle(name, parseToolArgs(definition, args)));
      } catch (error) {
        return cuToolError(error);
      }
    });
  }
}
