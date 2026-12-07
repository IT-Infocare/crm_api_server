# Infocare CRM — Standalone REST API Server

Standalone Node.js / Express REST API backend for **Infocare CRM** (Infocare Systems LLC), serving the Flutter web and mobile field-sales clients (`CRM web` and `crm_field`).

---

## Architecture & Stack

- **Runtime:** Node.js `>= 18.0.0`, Express 4 (`src/app.js`, `server.js`)
- **Database & Storage:** Supabase (PostgreSQL + Private Storage bucket for attachments)
- **Authentication:** Stateless HS256 JWT (`src/utils/jwt.js`, zero external auth deps) with 5-role RBAC (`src/middleware/auth.js`)
- **Email:** Nodemailer SMTP (`src/utils/mailer.js`) for password reset codes and lead follow-up emails
- **AI Assistant:** Email rewriting via Anthropic Claude API with deterministic rule-based fallback (`src/routes/ai.js`)
- **Local Fallback:** Optional in-memory `mockStore` (`src/models/mockStore.js`) for offline/local testing (disabled in production via `ENABLE_MOCK_FALLBACK=false`)
- **Hosting:** Render web service configured via [`render.yaml`](./render.yaml)
- **Tests:** Built-in `node:test` runner (`test/*.test.js`)

---

## Directory Structure

```text
crm_api_server/
├── server.js                     # Entry point, JWT_SECRET guard, keep-alive timeouts
├── package.json                  # Scripts & dependencies
├── render.yaml                   # Render deployment blueprint
├── .env.example                  # Required/optional environment variables template
├── src/
│   ├── app.js                    # Express app, middleware, route registration, error handlers
│   ├── config/
│   │   └── db.js                 # Supabase client initialization
│   ├── middleware/
│   │   └── auth.js               # JWT authentication & role guards (RBAC)
│   ├── models/
│   │   └── mockStore.js          # In-memory seed data / local fallback store
│   ├── routes/
│   │   ├── ai.js                 # /api/ai (email rewriting)
│   │   ├── attachments.js        # Reusable signed-URL attachment router (leads & quotations)
│   │   ├── auth.js               # /api/auth (login, refresh, me, password reset/change)
│   │   ├── branches.js           # /api/branches & /api/settings/branches
│   │   ├── campaigns.js          # /api/campaigns
│   │   ├── companies.js          # /api/companies
│   │   ├── customers.js          # /api/customers
│   │   ├── dashboard.js          # /api/dashboard (overview, summary, follow-ups, briefing)
│   │   ├── deals.js              # /api/deals & /api/pipeline
│   │   ├── designations.js       # /api/designations
│   │   ├── files.js              # /api/files (legacy presign stub)
│   │   ├── industries.js         # /api/industries
│   │   ├── leads.js              # /api/leads (CRUD, activities, email, attachments)
│   │   ├── products.js           # /api/products & /api/product-bundles
│   │   ├── quotations.js         # /api/quotations (CRUD, approval workflow, attachments)
│   │   ├── reports.js            # /api/reports
│   │   ├── settings.js           # /api/settings
│   │   ├── tasks.js              # /api/tasks
│   │   ├── users.js              # /api/users
│   │   └── visits.js             # /api/visits (field visits backed by activities)
│   └── utils/
│       ├── branchScope.js        # Tolerant branch comparison for branch_sales scoping
│       ├── dbUpdate.js           # Resilient Supabase updateRow / insertRows helpers
│       ├── jwt.js                # Minimal HS256 JWT sign/verify
│       ├── mailer.js             # SMTP email helper (reset codes & lead emails)
│       ├── normalize.js          # UUID checks, branch_id resolution, enum normalizers, PostgREST sanitizer
│       ├── password.js           # Zero-dep crypto.scrypt password hashing & legacy verification
│       ├── passwordReset.js      # HMAC 6-digit reset codes & bounded in-memory rate limiter
│       └── validators.js         # ISO timestamp & lead schedule validators
└── test/
    ├── auth.test.js
    ├── designationsLeads.test.js
    ├── followUpsAttachments.test.js
    └── passwordRoutes.test.js
```

---

## Quick Start

### 1. Install Dependencies

```bash
npm install
```

### 2. Configure Environment Variables

Copy `.env.example` to `.env` and fill in your values:

```bash
cp .env.example .env
```

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PORT` | No | `3000` | HTTP listen port |
| `NODE_ENV` | No | `production` | Runtime environment (`development` exposes error details) |
| `API_PREFIX` | No | `/api` | Base mount path for all API routes |
| `SUPABASE_URL` | Prod | — | Supabase project URL |
| `SUPABASE_KEY` | Prod | — | Supabase server-side API key (never expose to clients) |
| `JWT_SECRET` | **Yes** | — | Secret for HS256 JWT signing (min 16 chars; use 32+ random chars). Server exits on startup if missing. |
| `JWT_EXPIRES_IN` | No | `28800` | Access token lifetime in seconds (default 8 hours) |
| `ATTACHMENTS_BUCKET` | No | `attachments` | Private Supabase Storage bucket for lead/quotation attachments |
| `ENABLE_MOCK_FALLBACK` | No | `false` | Set `"true"` only for local/dev fallback on DB errors |
| `RESET_SECRET` | Prod | `SUPABASE_KEY` | Secret used to HMAC-sign 6-digit password reset codes |
| `SMTP_HOST` | Optional | — | SMTP server host for reset codes & lead emails |
| `SMTP_PORT` | No | `587` | SMTP port (`465` enables TLS `secure: true`) |
| `SMTP_USER` | Optional | — | SMTP username |
| `SMTP_PASS` | Optional | — | SMTP password |
| `SMTP_FROM` | Optional | `SMTP_USER` | Sender header address |
| `CORS_ORIGINS` | Optional | `*` | Comma-separated allowlist of CORS origins |
| `ANTHROPIC_API_KEY` | Optional | — | Enables Claude AI email rewriting in `/api/ai/rewrite-email` |
| `ANTHROPIC_MODEL` | Optional | `claude-sonnet-4-5` | Anthropic model ID for email rewriting |

### 3. Run the Server & Tests

```bash
# Development mode (auto-restart on file changes)
npm run dev

# Production mode
npm start

# Run automated test suite (uses mocked Supabase, no network required)
npm test
```

Server listens at `http://localhost:3000` with public health checks at `/`, `/health`, and `/api/health`.

---

## Authentication & Role-Based Access Control (RBAC)

All routes under `/api` require `Authorization: Bearer <token>`, except:
- `GET /`, `GET /health`, `GET /api/health`
- `POST /api/auth/login`
- `POST /api/auth/forgot-password`
- `POST /api/auth/reset-password`
- `POST /api/auth/change-password`

### Roles

| Role | Access |
| --- | --- |
| `admin` | Full read/write across all endpoints including `/api/users` and deleting any lead |
| `management` | Read/write across CRM records, master data (companies, branches, industries, designations, products, campaigns, settings), quotation approval, and attachment deletion |
| `branch_sales` | Branch-scoped leads & quotations; can create designations; can delete only leads they created |
| `kerala_back_office` | CRM operational access across branches; can create designations |
| `viewer` | Read-only (`GET`/`HEAD`) across the API plus `/api/auth/logout`, `/api/auth/refresh`, and `/api/ai/rewrite-email` |

Legacy role names (`manager`, `sales`, `sales_representative`, `sales_rep`, `kerala_backoffice`, `back_office`) are automatically normalized in `src/middleware/auth.js`. Unknown roles default to `viewer`.

---

## API Reference

All responses follow the envelope `{ "success": true|false, "message"?: string, "data"?: any }`.

### Health
- `GET /`, `GET /health`, `GET /api/health` — Service status & timestamp

### Auth (`/api/auth`)
- `POST /api/auth/login` — Authenticate with `{ username|email, password }`; returns `{ token, expires_in, user }`
- `GET /api/auth/me` — Fetch authenticated user profile
- `POST /api/auth/refresh` — Re-issue token with fresh role/branch from DB
- `POST /api/auth/logout` — Client logout acknowledgment
- `POST /api/auth/change-password` — Change password with current password verification
- `POST /api/auth/forgot-password` — Generate 6-digit HMAC reset code (emailed via SMTP or logged for admin)
- `POST /api/auth/reset-password` — Reset password using 6-digit code

### Leads (`/api/leads`)
- `GET /api/leads` — Paginated list (`branch`, `source`, `status`, `stage`, `page`, `limit`)
- `GET /api/leads/:id` — Single lead detail (with GPS fallback from latest visit activity)
- `POST /api/leads` — Create lead (supports `designation`, secondary contact `contact_name_2`/`contact_number_2`/`designation_2`, `next_follow_up_at`/`next_follow_up_type`, GPS coordinates, `BNI Reference` and other normalized sources)
- `PUT /api/leads/:id` — Update lead details
- `PATCH /api/leads/:id/status` — Update lead status
- `PATCH /api/leads/:id/owner` — Update lead owner
- `POST /api/leads/:id/convert` — Convert lead to customer (links/creates customer and marks lead converted/won)
- `DELETE /api/leads/:id` — Delete lead (admin or creator only; cascades to activities & tasks)
- `POST /api/leads/:id/send-email` — Send follow-up email via SMTP
- `GET /api/leads/:id/activities` — Lead activity timeline
- `POST /api/leads/:id/activities` — Log activity (`call`, `visit`, `site_survey`, `meeting`, `email`, `whatsapp`, `note`)
- `PUT /api/leads/:id/activities/:activityId` — Update activity
- `DELETE /api/leads/:id/activities/:activityId` — Delete activity
- `GET /api/leads/:id/attachments` — List attachments with 5-minute signed download URLs
- `POST /api/leads/:id/attachments/presign` — Create signed Supabase Storage upload URL (10 MB max, allowlisted document/image types)
- `POST /api/leads/:id/attachments` — Verify uploaded object and persist metadata
- `DELETE /api/leads/:id/attachments/:attachmentId` — Delete attachment (`admin`/`management` only)

### Customers (`/api/customers`)
- `GET /api/customers` — List customers (`search`, `branch`)
- `GET /api/customers/:id` — Customer detail
- `POST /api/customers` — Create customer (supports `industry_id`, secondary contact fields)
- `PUT /api/customers/:id` — Update customer
- `DELETE /api/customers/:id` — Delete customer

### Field Visits (`/api/visits`)
- `GET /api/visits` — List field visits (`branch`, `search`), backed by `activities` where `type = 'visit'`
- `GET /api/visits/:id` — Single visit detail
- `POST /api/visits` — Log field visit (links to existing lead by `lead_id`/phone/contact or auto-creates a `direct_visit` lead with GPS)
- `PUT /api/visits/:id` — Update visit
- `DELETE /api/visits/:id` — Delete visit

### Deals & Pipeline (`/api/deals`, `/api/pipeline`)
- `GET /api/deals` — List deals (`branch`, `stage`, `search`)
- `GET /api/pipeline` — Pipeline cards projected from leads (`branch`)
- `GET /api/deals/:id` — Single deal detail
- `POST /api/deals` — Create deal
- `PUT /api/deals/:id` — Update deal
- `DELETE /api/deals/:id` — Delete deal
- `PATCH /api/pipeline/deals/:id/stage` (also `PATCH /api/deals/:id/stage`) — Move lead/deal pipeline stage

### Quotations (`/api/quotations`)
- `GET /api/quotations` — List quotations (`branch` comma-separated, `status`, `search`)
- `GET /api/quotations/:id` — Quotation detail with `quotation_lines`
- `POST /api/quotations` — Create quotation
- `PUT /api/quotations/:id` — Update quotation
- `DELETE /api/quotations/:id` — Delete quotation
- `POST /api/quotations/:id/submit-approval` — Move status to `pending_approval`
- `POST /api/quotations/:id/approve` — Approve quotation (`admin`/`management` only)
- `POST /api/quotations/:id/send` — Mark quotation `sent`
- `GET|POST|DELETE /api/quotations/:id/attachments*` — Same signed-URL attachment flow as leads

### Tasks (`/api/tasks`)
- `GET /api/tasks` — List tasks (`status`, `priority`, `lead_id`, `branch`)
- `GET /api/tasks/:id` — Task detail
- `POST /api/tasks` — Create task
- `PUT /api/tasks/:id` — Update task (validates title, `due_at`, `status`, `assignee_id`, `lead_id`)
- `PATCH /api/tasks/:id/status` — Update task status
- `DELETE /api/tasks/:id` — Delete task

### Dashboard & Reports (`/api/dashboard`, `/api/reports`)
- `GET /api/dashboard` & `GET /api/dashboard/overview` — Consolidated KPI summary, leads-by-source, pending tasks, and briefing (`branch`)
- `GET /api/dashboard/summary` — KPI summary only (`branch`)
- `GET /api/dashboard/leads-by-source` — Source breakdown (`branch`)
- `GET /api/dashboard/follow-ups` — Open tasks + lead `next_follow_up_at` bucketed into `overdue` / `today` / `upcoming` (`tz_offset_minutes`, default `240` UTC+4, `limit`)
- `GET /api/dashboard/briefing` — Executive briefing placeholder
- `GET /api/reports/*` — Report endpoints (`leads-by-source`, `pipeline-value`, `conversion-rate`, `quotation-performance`; currently return empty payloads as clients compute from live data)

### Master Data & Administration
- **Users (`/api/users`):** `GET`, `POST`, `PUT /:id`, `DELETE /:id` (writes require `admin`)
- **Companies (`/api/companies`):** `GET`, `GET /:id`, `POST`, `PUT /:id`, `DELETE /:id` (writes require `admin`/`management`)
- **Branches (`/api/branches`, `/api/settings/branches`):** `GET`, `POST`, `PUT /:id`, `DELETE /:id` (writes require `admin`/`management`)
- **Industries (`/api/industries`):** `GET`, `POST`, `PUT /:id`, `DELETE /:id` (writes require `admin`/`management`)
- **Designations (`/api/designations`):** `GET`, `POST` (`admin`/`management`/`branch_sales`/`kerala_back_office`), `PUT /:id` & `DELETE /:id` (`admin`/`management`)
- **Products (`/api/products`, `/api/product-bundles`):** `GET`, `POST`, `POST /import`, `GET /bundles`, `PUT /:id`, `DELETE /:id` (writes require `admin`/`management`)
- **Campaigns (`/api/campaigns`):** `GET`, `GET /:id`, `POST`, `PUT /:id`, `DELETE /:id` (writes require `admin`/`management`; currently in-memory)
- **Settings (`/api/settings`):** `GET`, `PUT`, `GET /users` (writes require `admin`/`management`)

### AI & Legacy Files
- `POST /api/ai/rewrite-email` — Rewrite sales email drafts via Anthropic Claude (falls back to built-in rules if unconfigured/unavailable)
- `POST /api/files/presign` & `POST /api/files/complete` — Legacy placeholder upload endpoints (use `/:id/attachments` instead)

---

## Deployment (Render)

Deployment is defined in [`render.yaml`](./render.yaml) (`infocarecrm` web service). Set secret environment variables (`SUPABASE_URL`, `SUPABASE_KEY`, `SMTP_*`) in the Render dashboard; `JWT_SECRET` and `RESET_SECRET` are auto-generated.

To connect a Flutter client, set:

```env
API_BASE_URL=https://<your-render-service>.onrender.com/api
```

---

## Engineering Notes

See [`CLAUDE.md`](./CLAUDE.md) for codebase conventions, database schema quirks, and the prioritized list of known bugs, security items, and optimization tasks.
