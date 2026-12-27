# Agent 1 M1 implementation notes

- Contract and Golden fixture files are byte-for-byte copies of the owner-provided authoritative sources.
- Send `schema_version: "1.0.0"` on every POST; responses include `X-Contract-Version: 1.0.0` and `Cache-Control: no-store`.
- The Bearer token is bound server-side to exactly one `organization_id` and `store_id`. `store_name` is only compared with the bound store metadata when available; it never selects a tenant.
- Every POST must send `Idempotency-Key` (8–128 characters) equal to the JSON `idempotency_key`. The server hashes canonical JSON and scopes replay records by organization, store, endpoint, and key for at least seven days.
- Repeating a key and canonical body returns the original HTTP status and response bytes. Reusing the same key with changed content returns `409`.
- Row validation failures in chunk and translation requests are isolated; mixed accepted/rejected rows return `207` with `errors: [{ row_index, field, reason }]`. Replaying that key returns the same cached 207 response.
- M1 provides ingestion/service contracts and schema only. No M2/M3 dashboard UI is included.
