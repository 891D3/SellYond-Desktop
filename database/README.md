# PostgreSQL schema migrations

This directory contains PostgreSQL migrations for the Node.js/PostgreSQL runtime accepted by ADR 0054. Files use a zero-padded sequence and task-specific name; additive changes must be safe to inspect and rerun where practical. The project owner reviews and applies migrations to the existing dedicated development/test database through the approved change process. Agents do not create databases or run manual migration files.

## Current migration

- `migrations/015-ozon-online-product-metrics.sql` adds per-source metric status metadata and warehouse fulfillment detail to the existing Ozon listing detail table. Apply it only after owner review and before running the updated Ozon E2E against a database that does not yet contain these columns.
- `migrations/016-ozon-orders.sql` adds tenant-scoped Ozon FBS/rFBS order snapshots, sync runs, status events, and read capability activation. Prerequisites, owner-only manual application, and repeatable preflight are documented in [`migrations/README.md`](migrations/README.md). Do not run it automatically from tests or CI.
- `migrations/027-invite-code-ciphertext.sql` adds a nullable AES-256-GCM envelope column for SystemManager invite display. It leaves registration hash verification, RLS and grants unchanged, and does not restore historical codes. Apply only after owner review.
