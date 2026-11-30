---
name: Capacity evidence interpretation
description: Distinguish local synthetic processing capacity from paid-order throughput.
---

Treat provider-stubbed concurrency results as local-compute evidence, not as an
end-to-end order rate or a delivery-time promise. A single sandbox journey is
also insufficient to establish concurrent paid-order capacity.

**Why:** The capacity investigation deliberately removes external provider
queues, transfer latency, account quotas and real database behavior. Dividing
available worker slots by one observed journey time ignores those constraints.

**How to apply:** State the tested machine, workload, provider/database doubles
and measurement bounds with any capacity claim. Check real provider quotas,
database behavior and representative media before raising an operating limit;
keep proposed tuning separate from measurement and obtain approval first.
