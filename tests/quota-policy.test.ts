import { describe, expect, it } from 'vitest';
import { planQuotaResponse, quotaPolicySchema, type QuotaPolicy, type QuotaPolicyContext } from '../src/auth/quota-policy.js';

const policy = (): QuotaPolicy => ({ version: 1, revision: 'revision-1', provider: 'chatgpt', accountId: 'account-1', workspaceId: 'factory', steps: [
  { action: 'redeem-reset', unavailable: 'next' },
  { action: 'use-extra-usage', unavailable: 'next', spend: { currency: 'USD', maxTransactionMinor: 50, maxPeriodMinor: 100, periodSeconds: 86400 } },
  { action: 'wait', maxWaitSeconds: 30 },
] });
const context = (): QuotaPolicyContext => ({ provider: 'chatgpt', accountId: 'account-1', workspaceId: 'factory', policyRevision: 'revision-1', now: 1000, deadline: 60000,
  cancelled: false, partialInference: false, resetBeforePaidEnforceable: true,
  allowance: { provider: 'chatgpt', accountId: 'account-1', poolId: 'weekly', source: 'provider', state: 'exhausted', observedAt: 999, validUntil: 2000, nextResetAt: 20000 }, capabilities: {},
});

describe('ordered exhausted-account policy preview', () => {
  it('defaults off and rejects unknown or unbounded paid configuration', () => {
    expect(planQuotaResponse(null, context())).toEqual({ kind: 'hold', reason: 'policy-disabled' });
    for (const p of [{ ...policy(), enabled: true }, { ...policy(), version: 2 }, { ...policy(), steps: [] },
      { ...policy(), steps: [{ action: 'purchase-reset', unavailable: 'next' }] },
      { ...policy(), steps: [{ action: 'wait', maxWaitSeconds: 1 }, { action: 'stop' }] },
      { ...policy(), steps: [{ action: 'redeem-reset', unavailable: 'next' }, { action: 'redeem-reset', unavailable: 'next' }] },
      { ...policy(), steps: [{ action: 'purchase-credits', unavailable: 'hold', spend: { currency: 'usd', maxTransactionMinor: 1, maxPeriodMinor: 2, periodSeconds: 1 } }] },
      { ...policy(), steps: [{ action: 'purchase-credits', unavailable: 'hold', spend: { currency: 'USD', maxTransactionMinor: 3, maxPeriodMinor: 2, periodSeconds: 1 } }] },
    ]) expect(planQuotaResponse(p, context())).toEqual({ kind: 'hold', reason: 'invalid-policy' });
  });
  it('selects the first supported action without executing anything or changing task limits', () => {
    const c = context(); c.capabilities = { 'redeem-reset': 'supported', 'use-extra-usage': 'supported' };
    const before = structuredClone(c);
    expect(planQuotaResponse(policy(), c)).toEqual({ kind: 'candidate', stepIndex: 0, step: policy().steps[0], poolId: 'weekly' });
    expect(c).toEqual(before);
    c.capabilities['redeem-reset'] = 'unsupported';
    expect(planQuotaResponse(policy(), c)).toMatchObject({ kind: 'candidate', stepIndex: 1 });
    expect(planQuotaResponse(policy(), c, 2)).toEqual({ kind: 'wait', until: 20000 });
    expect(planQuotaResponse(policy(), context())).toEqual({ kind: 'wait', until: 20000 });
    const p = policy(); p.steps.splice(1, 1);
    expect(planQuotaResponse(p, context())).toEqual({ kind: 'wait', until: 20000 });
  });
  it('never equates rate limits, estimates, stale observations or another pool/account with exhaustion', () => {
    for (const patch of [{ state: 'available' }, { state: 'rate-limited' }, { state: 'unknown' }, { source: 'local' },
      { accountId: 'other' }, { provider: 'claude' }, { poolId: '' }, { observedAt: 1001 }, { observedAt: NaN }, { validUntil: 1000 }, { validUntil: Infinity }]) {
      const c = context(); Object.assign(c.allowance, patch);
      expect(planQuotaResponse(policy(), c)).toEqual({ kind: 'hold', reason: 'confirmed-exhaustion-required' });
    }
  });
  it('holds changed authority, expired tasks and uncertain partial inference', () => {
    for (const patch of [{ accountId: 'other' }, { workspaceId: 'other' }, { policyRevision: 'new' }, { provider: 'claude' }]) {
      expect(planQuotaResponse(policy(), Object.assign(context(), patch))).toEqual({ kind: 'hold', reason: 'policy-binding-changed' });
    }
    for (const patch of [{ cancelled: true }, { deadline: 1000 }, { now: NaN }, { deadline: Infinity }]) {
      expect(planQuotaResponse(policy(), Object.assign(context(), patch))).toEqual({ kind: 'hold', reason: 'task-inactive' });
    }
    expect(planQuotaResponse(policy(), { ...context(), partialInference: true })).toEqual({ kind: 'hold', reason: 'inference-outcome-uncertain' });
    expect(planQuotaResponse(policy(), { ...context(), resetBeforePaidEnforceable: false })).toEqual({ kind: 'hold', reason: 'reset-before-paid-unverifiable' });
    for (const index of [-1, 3, NaN, 0.5]) expect(planQuotaResponse(policy(), context(), index)).toEqual({ kind: 'hold', reason: 'invalid-step' });
  });
  it('distinguishes manual action, unsupported hold, exhausted policy and stop', () => {
    const p = policy(); p.steps = [{ action: 'redeem-reset', unavailable: 'hold' }];
    const c = context(); c.capabilities['redeem-reset'] = 'action-required';
    expect(planQuotaResponse(p, c)).toEqual({ kind: 'action-required', action: 'redeem-reset' });
    expect(planQuotaResponse(p, context())).toEqual({ kind: 'hold', reason: 'unsupported-action' });
    p.steps = [{ action: 'redeem-reset', unavailable: 'next' }];
    expect(planQuotaResponse(p, context())).toEqual({ kind: 'hold', reason: 'policy-exhausted' });
    p.steps = [{ action: 'stop' }];
    expect(planQuotaResponse(p, context())).toEqual({ kind: 'stop' });
  });
  it('never waits beyond the original deadline or configured maximum', () => {
    for (const nextResetAt of [undefined, NaN, 1000, 60000, 31001]) {
      const c = context(); c.allowance.nextResetAt = nextResetAt;
      expect(planQuotaResponse(policy(), c)).toEqual({ kind: 'hold', reason: 'reset-outside-wait-window' });
    }
  });
  it('keeps every paid action distinct and requires its own bounded spend configuration', () => {
    for (const action of ['purchase-reset', 'use-extra-usage', 'purchase-credits'] as const) {
      const p = policy(); p.steps = [{ action, unavailable: 'hold', spend: { currency: 'EUR', maxTransactionMinor: 1, maxPeriodMinor: 2, periodSeconds: 3600 } }];
      expect(quotaPolicySchema.parse(p)).toEqual(p);
      const c = context(); c.capabilities[action] = 'supported';
      expect(planQuotaResponse(p, c)).toMatchObject({ kind: 'candidate', step: { action } });
    }
  });
});
