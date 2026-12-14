import { z } from 'zod';

const id = z.string().min(1).max(512).regex(/^[^\s\x00-\x1f\x7f]+$/);
const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const spend = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/),
  maxTransactionMinor: positiveInteger,
  maxPeriodMinor: positiveInteger,
  periodSeconds: positiveInteger,
}).refine(p => p.maxTransactionMinor <= p.maxPeriodMinor);
const unavailable = z.enum(['next', 'hold']);

export const quotaPolicySchema = z.strictObject({
  version: z.literal(1),
  revision: id,
  provider: z.enum(['chatgpt', 'claude']),
  accountId: id,
  workspaceId: id,
  steps: z.array(z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('redeem-reset'), unavailable }),
    z.strictObject({ action: z.literal('purchase-reset'), unavailable, spend }),
    z.strictObject({ action: z.literal('use-extra-usage'), unavailable, spend }),
    z.strictObject({ action: z.literal('purchase-credits'), unavailable, spend }),
    z.strictObject({ action: z.literal('wait'), maxWaitSeconds: positiveInteger }),
    z.strictObject({ action: z.literal('stop') }),
  ])).min(1).max(6),
}).superRefine((policy, ctx) => {
  const seen = new Set<string>();
  policy.steps.forEach((step, index) => {
    if (seen.has(step.action) || index < policy.steps.length - 1 && (step.action === 'wait' || step.action === 'stop'))
      ctx.addIssue({ code: 'custom', path: ['steps', index], message: 'Actions must be unique; wait and stop must be terminal.' });
    seen.add(step.action);
  });
});

export type QuotaPolicy = z.infer<typeof quotaPolicySchema>;
export type QuotaStep = QuotaPolicy['steps'][number];
export interface ExhaustedAllowance {
  provider: QuotaPolicy['provider']; accountId: string; poolId: string;
  observedAt: number; validUntil: number;
  state: 'exhausted' | 'available' | 'rate-limited' | 'unknown';
  source: 'provider' | 'local';
  nextResetAt?: number;
}
export interface QuotaPolicyContext {
  provider: QuotaPolicy['provider']; accountId: string; workspaceId: string; policyRevision: string;
  now: number; deadline: number; cancelled: boolean; partialInference: boolean;
  allowance: ExhaustedAllowance;
  /** Supplied by the trusted adapter after verifying this account's supported controls. */
  capabilities: Partial<Record<QuotaStep['action'], 'supported' | 'action-required' | 'unsupported'>>;
  /** Required if any step relies on preventing automatic paid spillover. */
  resetBeforePaidEnforceable: boolean;
}
export type QuotaDecision =
  | { kind: 'hold'; reason: string }
  | { kind: 'stop' }
  | { kind: 'wait'; until: number }
  | { kind: 'action-required'; action: QuotaStep['action'] }
  | { kind: 'candidate'; stepIndex: number; step: QuotaStep; poolId: string };

/** Read-only admission preview. A candidate is NOT authority to execute or retry inference. */
export function planQuotaResponse(input: unknown, context: QuotaPolicyContext, startIndex = 0): QuotaDecision {
  if (input == null) return { kind: 'hold', reason: 'policy-disabled' };
  const parsed = quotaPolicySchema.safeParse(input);
  if (!parsed.success) return { kind: 'hold', reason: 'invalid-policy' };
  const policy = parsed.data;
  if (policy.provider !== context.provider || policy.accountId !== context.accountId ||
      policy.workspaceId !== context.workspaceId || policy.revision !== context.policyRevision)
    return { kind: 'hold', reason: 'policy-binding-changed' };
  if (!Number.isSafeInteger(context.now) || !Number.isSafeInteger(context.deadline) || context.now >= context.deadline || context.cancelled)
    return { kind: 'hold', reason: 'task-inactive' };
  if (context.partialInference) return { kind: 'hold', reason: 'inference-outcome-uncertain' };
  const allowance = context.allowance;
  if (allowance.provider !== policy.provider || allowance.accountId !== policy.accountId ||
      allowance.source !== 'provider' || allowance.state !== 'exhausted' || !id.safeParse(allowance.poolId).success ||
      !Number.isSafeInteger(allowance.observedAt) || !Number.isSafeInteger(allowance.validUntil) ||
      allowance.observedAt > context.now || allowance.validUntil <= context.now)
    return { kind: 'hold', reason: 'confirmed-exhaustion-required' };
  if (!Number.isSafeInteger(startIndex) || startIndex < 0 || startIndex >= policy.steps.length)
    return { kind: 'hold', reason: 'invalid-step' };
  if (policy.steps.some(s => s.action === 'redeem-reset' || s.action === 'purchase-reset') &&
      policy.steps.some(s => 'spend' in s) && !context.resetBeforePaidEnforceable)
    return { kind: 'hold', reason: 'reset-before-paid-unverifiable' };
  for (let index = startIndex; index < policy.steps.length; index++) {
    const step = policy.steps[index]!;
    if (step.action === 'stop') return { kind: 'stop' };
    if (step.action === 'wait') {
      const until = allowance.nextResetAt;
      if (!Number.isSafeInteger(until) || until! <= context.now || until! >= context.deadline ||
          until! - context.now > step.maxWaitSeconds * 1000)
        return { kind: 'hold', reason: 'reset-outside-wait-window' };
      return { kind: 'wait', until: until! };
    }
    const capability = context.capabilities[step.action];
    if (capability === 'supported') return { kind: 'candidate', stepIndex: index, step, poolId: allowance.poolId };
    if (step.unavailable === 'next') continue;
    return capability === 'action-required' ? { kind: 'action-required', action: step.action } : { kind: 'hold', reason: 'unsupported-action' };
  }
  return { kind: 'hold', reason: 'policy-exhausted' };
}
