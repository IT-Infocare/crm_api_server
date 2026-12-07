# CLAUDE.md — Infocare CRM API Server

Engineering guide and resumption context for working on `crm_api_server`.

---

## 1. Project Context

- **What this is:** Standalone Express 4 REST API backend for **Infocare CRM** (Infocare Systems LLC — UAE & multi-branch IT, CCTV, surveillance, and access control sales across Dubai/DXB, Ras Al Khaimah/RAK, Sharjah/FZC, Kerala/KER, and Iraq/IRQ).
- **Clients:** Flutter web app (`CRM web`) and Flutter mobile app (`crm_field`). Preserve API response shapes and field aliases expected by both clients.
- **Stack:** Node.js `>=18` (CommonJS, no TypeScript, no build step), Express 4, `@supabase/supabase-js`, `nodemailer`, deployed on Render (`render.yaml`).
- **Last known commit state (2026-12-07 audit):**
  - **2026-12-07 hardening & bug-fix pass:** Applied P0/P1/P2 fixes across auth/passwords, RBAC branch scoping, leads, quotations, tasks, deals, dashboard, customers, visits, branches, companies, industries, settings, products, AI, and `init_db.js`.

---

## 2. Essential Commands

```bash
npm start          # Start server (requires JWT_SECRET >= 16 chars in .env or environment)
npm run dev        # Start with node --watch
npm test           # Run all tests with built-in node:test runner (no external DB needed)
```

> **Note:** `package.json`'s `test` script explicitly lists test files (`test/passwordRoutes.test.js`, `test/followUpsAttachments.test.js`, `test/auth.test.js`, `test/designationsLeads.test.js`, `test/fixesRegression.test.js`). When adding a new test file, add it to the `"test"` script in `package.json`.

---

## 3. Architecture & Conventions

### Entry & Middleware Flow
1. `server.js` loads `dotenv`, validates `JWT_SECRET` via `src/utils/jwt.js` (exits 1 if missing/short), starts Express (`src/app.js`), and configures `keepAliveTimeout = 65000` / `headersTimeout = 66000` (for Render reverse proxy).
2. `src/app.js` mounts:
   - `cors()`, `express.json({ limit: '10mb' })`, `express.urlencoded({ extended: true })`
   - Public health endpoints: `GET /`, `GET /health`, `GET /api/health`
   - Global auth middleware on `prefix` (`/api`): `authenticate` (`src/middleware/auth.js`)
   - Route modules with role guards (`requireRole`, `requireRoleForWrites`)
   - Global error handler & 404 handler

### Response Contract
All endpoints return:
```json
{ "success": true, "message": "...", "data": {} }
```
Errors return HTTP `4xx`/`5xx` with `{ "success": false, "message": "..." }`.

### Auth & RBAC (`src/middleware/auth.js`, `src/utils/jwt.js`)
- Minimal HS256 JWT using Node's built-in `crypto` (no `jsonwebtoken` dependency).
- Canonical roles: `admin`, `management`, `branch_sales`, `kerala_back_office`, `viewer`.
- `authenticate` sets `req.user = { id, role, branch }` and blocks non-`GET`/`HEAD` requests for `viewer` (except `/auth/logout`, `/auth/refresh`, `/ai/rewrite-email`).
- Never trust user identity fields (`created_by`, `uploaded_by`, `captured_by_user_id`) from `req.body`; always derive from `req.user.id`.

### Database Patterns & Schema Quirks
- **Supabase client:** `src/config/db.js` exports `{ supabase, hasSupabase }`. Always import `const { supabase } = require('../config/db')` (do not destructure lazily or cache differently if tests mock `require.cache` for `src/config/db.js` before requiring `src/app.js`).
- **Resilient writes:** `src/utils/dbUpdate.js` (`updateRow`, `insertRows`, `sendUpdateFailure`) retries Supabase queries after stripping unknown columns (`PGRST204`), bad enum/UUID syntax (`22P02`), or broken FKs (`23503`). Prefer explicit column whitelists (like `LEAD_COLUMNS` in `src/routes/leads.js` or `toRow` in `src/routes/products.js`) over passing raw `req.body`.
- **Branches (`branch` vs `branch_id`):** Clients send inconsistent branch strings (`DXB`, `Dubai`, `Infocare Systems FZC`, etc.), while Supabase tables require a valid `branches.id` UUID in `branch_id` (`NOT NULL` FK). `src/utils/normalize.js` resolves `branch_id` with a 5-minute in-memory cache (`getBranches`).
- **Field Visits (`src/routes/visits.js`):** Stored in `activities` with `type = 'visit'`. Extra visit fields (`Contact`, `Mobile`, `Interested in`, `Notes`, `Location`, `Photos`, `Voice note`, `Source`) are serialized as `Key: Value` lines in `activities.body` and parsed back on read. Every visit must have a `lead_id` (`activities` has a CHECK constraint requiring `lead_id` or `deal_id`).
- **Attachments (`src/routes/attachments.js`):** Factory `attachmentRoutes('lead' | 'quotation')` mounted under `/:id/attachments`. Uses 3-step direct-to-Supabase-Storage signed upload (`POST /presign` -> client `PUT` -> `POST /` verify & insert metadata) and 5-minute signed download URLs. Max 10 MB, strict extension+MIME allowlist.
- **Tasks status enum:** Supabase `tasks.status` uses `open | done | cancelled` (clients sometimes send `pending` / `completed` / `is_completed`).
- **Lead sources & stages:** Normalized via `src/utils/normalize.js` (`normalizeLeadSource`, `normalizeLeadStage`, `normalizeActivityType`). `leads.product_interest` is `text[]` in Supabase.

### Testing Pattern
Tests use `node:test` + `node:assert` and inject an in-memory stub into `require.cache[require.resolve('../src/config/db')]` **before** requiring `../src/app`, then bind `app.listen(0)` and hit endpoints with native `fetch`. Follow `test/auth.test.js` and `test/designationsLeads.test.js` as templates.

---

## 4. Resolved Fixes & Remaining Backlog

### Completed in 2026-12-07 Audit Pass
- Removed hardcoded PostgreSQL credentials from `init_db.js` (now requires `DATABASE_URL`).
- Added zero-dep `crypto.scrypt` password hashing (`src/utils/password.js`) with transparent legacy plaintext upgrade on login, constant-time `change-password`, mandatory password validation on `POST /api/users`, and `stripPassword` defense-in-depth.
- Added security response headers and optional `CORS_ORIGINS` allowlist in `src/app.js`; added rate limiting on `POST /api/leads/:id/send-email` and bounded eviction on `createLimiter`.
- Fixed PostgREST `.or()` filter injection via `sanitizePostgrestValue` (`src/utils/normalize.js`).
- Added `.eq('lead_id', id)` to `PUT`/`DELETE /api/leads/:id/activities/:activityId` (fixed cross-lead IDOR).
- Enforced consistent `branch_sales` scoping across `leads`, `quotations`, `tasks`, `deals`/`pipeline`, `customers`, `visits`, and `dashboard`.
- Implemented real Supabase persistence for `PATCH /api/leads/:id/owner`, `POST /api/leads/:id/convert`, `GET/POST/PUT/DELETE /api/quotations` (including `quotation_lines`), `GET/POST/PUT/DELETE /api/deals`, and `GET/POST/PATCH /api/tasks`.
- Fixed `GET /api/leads` Supabase `search`/`owner` filtering and clamped `page`/`limit`; deduplicated auto-created customers on `POST /api/leads`; cleaned up orphaned `attachments` & Storage files on lead/quotation delete.
- Fixed dashboard task filter (`.in('status', ['open', 'pending'])` instead of `.neq('status', 'completed')`), deduplicated `/overview` and `/summary`, and wired `/briefing` to live summary data.
- Removed full-table `tasks` scans from `GET /api/leads/:id/activities` and `GET /api/pipeline`; unified branch aliases (including `KER` and `IRQ`), added in-flight dedup & cache invalidation to `getBranches`, added optional pagination (`page`/`limit`), enforced `ENABLE_MOCK_FALLBACK=false` across routes, updated Anthropic model + 15s timeout in `src/routes/ai.js`, and added graceful shutdown in `server.js`.

### Remaining Operational & Longer-Term Items
1. **Rotate Supabase DB password & purge git history** for the previously committed connection string in `init_db.js` (manual security action in Supabase dashboard + `git filter-repo`).
2. **Persist `campaigns` and `settings`** in Supabase tables (currently in-memory `mockStore`).
3. **Structured storage for field visits:** Replace `Key: Value` text encoding in `activities.body` (`src/routes/visits.js`) with a `jsonb` metadata column or dedicated `visits` table.
4. **Retire legacy `/api/files` stub** once both Flutter clients fully use `/:id/attachments`.
5. **Server-side SQL/RPC aggregations** for `/api/dashboard` and `/api/reports` as table volumes grow.
6. **Ops:** Consider upgrading Render (`render.yaml`) from `plan: free` to avoid cold starts, and remove `pg` from `package.json` if `init_db.js` is retired.

---

## 5. Rules When Making Changes

- Always run `npm test` after edits and add regression tests for any bug fix or RBAC change.
- Never commit `.env`, database passwords, API keys, `*.log`, or archive files.
- Keep `ENABLE_MOCK_FALLBACK=false` behavior strict: when Supabase is configured and `ENABLE_MOCK_FALLBACK !== 'true'`, return a real error or empty array rather than substituting `mockStore` demo records.
- Keep both Flutter clients (`CRM web` and `crm_field`) backward-compatible when renaming or normalizing response fields.
