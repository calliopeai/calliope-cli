# Exhausted-account policies (in development)

An operator can describe an ordered response to confirmed subscription exhaustion.
Version 1 binds a policy to a provider, account, workspace and immutable revision.
No policy means disabled. Project or model instructions cannot install this policy.

The actions are distinct: `redeem-reset`, `purchase-reset`, `use-extra-usage`,
`purchase-credits`, `wait`, and `stop`. Each unavailable provider action either
advances to the next configured step or holds. Wait and stop are terminal.
Every paid step requires currency, transaction and account-period ceilings in
integer minor units. Those ceilings do not replace the original task allowance.

`planQuotaResponse` is a pure preview, not an execution grant. It requires fresh
provider evidence identifying the exhausted account and pool, the original task's
absolute deadline, and verified adapter capabilities. A generic 429, local cooldown,
near-limit observation or uncertain partial inference cannot admit an action.
Unknown capabilities hold or follow the operator's explicit unavailable behavior.
Wait returns a wake time only inside both the configured wait window and original
deadline; it neither sleeps nor renews the task.

For example, these steps express reset, then bounded extra usage, then waiting:

```json
[
  { "action": "redeem-reset", "unavailable": "next" },
  {
    "action": "use-extra-usage",
    "unavailable": "next",
    "spend": {
      "currency": "USD",
      "maxTransactionMinor": 50,
      "maxPeriodMinor": 100,
      "periodSeconds": 86400
    }
  },
  { "action": "wait", "maxWaitSeconds": 3600 }
]
```

These example amounts grant no spending permission. A complete policy also needs
its version and binding fields. Reset-first with paid fallback requires verified
control of automatic paid spillover; otherwise admission holds.

The planner does not yet configure accounts, call providers, redeem resets,
purchase anything, enable extra usage or retry inference. Execution requires
durable account fencing, quote/offer validation, atomic shared reservations,
stable request identity, unknown-outcome reconciliation, confirmed refreshed
allowance and supported provider authorization. A candidate result alone is
insufficient. Browser-only actions must remain explicit manual actions.
