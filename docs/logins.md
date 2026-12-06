# Logins in pi-provimux

Reference for subscription logins (`oauth`) in pi-provimux. The [README](../README.md) covers API keys.

Provimux can also use a subscription login you own; whether a provider allows that is set by its terms, and you are
responsible for following them.

In pi-provimux, a login shows as `sub` where a key shows as `api`: in a model's name (`Anthropic sub, fallback api`),
in the footer (`answered: Anthropic sub`), and in `/provimux-route`. When `/provimux-route release` would move a
conversation to a login, it says that the amounts are quota of the subscription, not money.

For other extensions over `provimux:bridge:v3` (see [reference](reference.md#extension-bridge-provimuxbridgev3)),
`getModelRoute(modelId)` reports each account's `kind` (`"oauth"` for a login, `"apikey"` for an API key, or
`"unknown"`), `provider`, `priority`, `host`, and `forecast`. After a turn completes, `onConfirmedTurnOutcome` delivers
the confirmed `AnsweredAttempt` receipt (`receipt.account`, `receipt.entry`, `receipt.billing_mode`) and `settlement`
(`billing`, `reference`), so a Claude login and a Devin login serving the same model are told apart.

How Provimux itself handles logins is in
[Provimux's logins reference](https://github.com/ngvoicu/provimux/blob/main/.github/provimux/logins.md).
