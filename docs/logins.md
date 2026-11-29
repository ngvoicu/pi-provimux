# Logins in pi-provimux

Reference for subscription logins (`oauth`) in pi-provimux. The [README](../README.md) covers API keys.

Provimux can also use a subscription login you own; whether a provider allows that is set by its terms, and you are
responsible for following them.

In pi-provimux, a login shows as `sub` where a key shows as `api`: in a model's name (`Anthropic sub, fallback api`),
in the footer (`answered: Anthropic sub`) and in `/provimux-route`. When `/provimux-route release` would move a
conversation to a login, it says that the amounts are quota of the subscription, not money.

For other extensions, `model-upstreams:answered` reads the provider from the response, so a Claude login and a Devin
login serving the same model are told apart; an upstream's `subscription` is `true` for a login.

How Provimux itself handles logins is in
[Provimux's logins reference](https://github.com/ngvoicu/provimux/blob/main/.github/provimux/logins.md).
