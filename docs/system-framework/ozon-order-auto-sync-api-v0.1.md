# Ozon order auto sync API v0.1

## Platform settings

`GET /api/system/ozon-order-sync-settings` and `PUT /api/system/ozon-order-sync-settings` require an authenticated SystemManager. The GET response contains only `{ enabled, intervalHours, windowDays }`. PUT accepts exactly `{ enabled: boolean, intervalHours: 1 | 2 | 4 }`, writes both platform settings and change audit rows in one transaction, and returns `400 invalid_ozon_order_sync_settings` for other shapes.

The defaults are disabled, two hours, and a fixed 30-day window. Updating the settings does not synchronously launch a run. A future scheduler tick uses the current values. Turning the platform gate off nulls schedule due times but leaves each organization's preference untouched; reopening the platform gate allows a later tick to re-seed eligible schedules with stable jitter.

## Organization setting

`PUT /api/organizations/:organizationId/ozon-order-sync-settings` accepts exactly `{ enabled: boolean }`. It requires an active organization Admin with `integration.manage`; active Members and cross-organization callers receive `403 not_authorized`. The Origin guard applies as for other cookie-authenticated writes. Invalid organization IDs return `404 not_found`; invalid request shapes return `400 invalid_ozon_order_sync_settings`.

The preference is stored in the existing `organization_settings.preferences.ozonOrderSyncEnabled` JSON key. A missing key or settings row means `false`. The update and `organization.ozon_order_sync_updated` audit event (old/new boolean and actor) share one transaction. Admins may preconfigure this value while the platform gate is off; the API keeps the preference, while the client disables the switch and displays that it will take effect after the platform gate is opened. No schema migration is required.

Turning the organization switch off nulls this organization's `next_due_at` values without clearing per-store pause reasons or failure counts. Already-running syncs finish their current run; the completion path rechecks both gates before scheduling another run. Turning it on does not synchronously start runs; a later scheduler tick seeds due times with stable jitter.

## Business store status

`GET /api/ozon/orders/stores?organizationId=<id>` retains the existing `sales.view` authorization and tenant scope. Each store returns `globalAutoSyncEnabled`, `orgAutoSyncEnabled`, `effectiveAutoSyncEnabled` (their AND), `canManageAutoSync`, `autoSyncEnabled` (compatibility alias for effective state), `autoSyncIntervalHours`, `autoSyncWindowDays`, `autoSyncNextDueAt`, `autoSyncPausedReason`, and `lastAutoSyncAt`. `canManageAutoSync` is true only for an Admin with `integration.manage`. A missing due time means either gate is off, the store is paused, or it lacks an active, connected and unexpired credential. These remain organization-scoped DTOs; no other organization's settings or store data are returned.

Automatic runs use a fixed 30-day window, retain the existing cursor scan and detail confirmation, and share the per-store running-run constraint with manual sync. Manual sync keeps its existing request shape and selected range.

## Operations

Database migration `026-ozon-order-auto-sync.sql` provisions the platform gate and schedule tables and remains unchanged by the organization setting. No migration 027 is needed. The Node scheduler is disabled unless `OZON_ORDER_AUTO_SYNC_RUNTIME_ENABLED=true` is explicitly set. `SELLYOND_E2E_OZON_AUTO_SYNC_TICK=1` exposes a one-tick test route only in development. Production rollout applies migration 026 manually, then enables the platform gate through SystemManager; organization Admins can independently opt their organization in.
