# Browser automation boundaries

Act against the latest observation with a fresh idempotency key. Navigation ends an observation; inspect again before mutating.

Closing an agent tab must remove its target before returning and cancel operations still using it. Certificate exceptions belong to the profile's memory and require an explicit user click; automation cannot grant one. Agent CDP input must never grant clipboard access.

See [browser implementation](../../../apps/web/src/features/preview/) and [desktop guest policy](../../../apps/desktop/src/).
