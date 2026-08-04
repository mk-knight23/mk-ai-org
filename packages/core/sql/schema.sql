-- =====================================================================
-- MK AI Organization -- Phase 1 authoritative schema.
-- Dialect: PostgreSQL 15+. THIS FILE IS THE ONLY SCHEMA SOURCE OF TRUTH.
--
-- The local SQLite test database is produced from this exact file by
-- toSqlite() in packages/core/sql/dialect.ts. There is deliberately no
-- second schema file, so local and production cannot drift.
-- packages/core/sql/dialect.test.ts fails the build if any table, index or
-- enumerated CHECK list here diverges from the frozen contracts.
--
-- Contract source for every enumerated CHECK below:
--   tasks.source       <- TaskRecord.source            (packages/contracts/task.ts)
--   tasks.intent       <- INTENTS                      (packages/contracts/task.ts)
--   tasks.risk         <- RISK_LEVELS                  (packages/contracts/task.ts)
--   tasks.worker       <- WORKERS                      (packages/contracts/task.ts)
--   tasks.state        <- TASK_STATES                  (packages/contracts/task.ts)
--   task_events.type   <- EVENT_TYPES                  (packages/contracts/events.ts)
--   audit_log.type     <- EVENT_TYPES                  (packages/contracts/events.ts)
--   approvals.action   <- ACTIONS_REQUIRING_APPROVAL   (packages/contracts/approval.ts)
--   approvals.state    <- APPROVAL_STATES              (packages/contracts/approval.ts)
--   memory_records.sensitivity <- MEMORY_SENSITIVITY   (packages/core/memory-policy.ts)
--   memory_records.embedding   <- EMBEDDING_DIMENSIONS (packages/core/memory-policy.ts)
--   integrations.*     <- packages/core/integration-policy.ts
-- =====================================================================

-- gen_random_uuid().
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- pgvector, required by memory_records.embedding below. Provided by the
-- pgvector/pgvector:0.8.6-pg17 image the compose file provisions.
-- SQLite has no vector type or access method, so toSqlite() strips every
-- CREATE EXTENSION statement; dialect.test.ts asserts that exclusion by name.
CREATE EXTENSION IF NOT EXISTS vector;

-- ---------------------------------------------------------------------
-- tasks -- mirrors TaskRecord field for field. Deterministic code in
-- packages/core/task-service.ts is the only writer of `state`.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tasks (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  operator        TEXT NOT NULL CONSTRAINT tasks_operator_nonempty CHECK (length(operator) > 0),
  source          TEXT NOT NULL CONSTRAINT tasks_source_valid CHECK (source IN ('telegram','n8n','cron','api')),
  project         TEXT,
  intent          TEXT NOT NULL CONSTRAINT tasks_intent_valid CHECK (intent IN ('research','content','code','email','automate','status','admin','unknown')),
  risk            TEXT NOT NULL CONSTRAINT tasks_risk_valid CHECK (risk IN ('low','medium','high','critical')),
  worker          TEXT NOT NULL DEFAULT 'none' CONSTRAINT tasks_worker_valid CHECK (worker IN ('hermes','opencode','n8n','reliability','none')),
  model_alias     TEXT,
  real_model      TEXT,
  budget_usd      NUMERIC(12,6) NOT NULL DEFAULT 0 CONSTRAINT tasks_budget_nonneg CHECK (budget_usd >= 0),
  spent_usd       NUMERIC(12,6) NOT NULL DEFAULT 0 CONSTRAINT tasks_spent_nonneg CHECK (spent_usd >= 0),
  state           TEXT NOT NULL DEFAULT 'received' CONSTRAINT tasks_state_valid CHECK (state IN ('received','validated','planned','awaiting_approval','queued','running','validating','completed','failed','quarantined','cancelled','rolled_back')),
  goal            TEXT NOT NULL CONSTRAINT tasks_goal_nonempty CHECK (length(goal) > 0),
  result          TEXT,
  failure         TEXT,
  iterations      INTEGER NOT NULL DEFAULT 0 CONSTRAINT tasks_iterations_nonneg CHECK (iterations >= 0),
  max_iterations  INTEGER NOT NULL DEFAULT 8 CONSTRAINT tasks_max_iterations_positive CHECK (max_iterations > 0),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  idempotency_key TEXT NOT NULL CONSTRAINT tasks_idem_nonempty CHECK (length(idempotency_key) > 0),
  CONSTRAINT tasks_idempotency_key_unique UNIQUE (idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks (state);
CREATE INDEX IF NOT EXISTS idx_tasks_operator_created ON tasks (operator, created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_updated_at ON tasks (updated_at);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks (project) WHERE project IS NOT NULL;

-- ---------------------------------------------------------------------
-- task_events -- append-only event log. Replaying an idempotency_key is a
-- no-op by construction (unique index + ON CONFLICT DO NOTHING).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS task_events (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type            TEXT NOT NULL CONSTRAINT task_events_type_valid CHECK (type IN ('task.received','task.state_changed','task.result','approval.requested','approval.decided','model.call','cost.recorded','health.check','incident.opened','incident.closed','backup.completed','restore.tested','emergency.stop','emergency.resume','policy.violation')),
  idempotency_key TEXT NOT NULL CONSTRAINT task_events_idem_nonempty CHECK (length(idempotency_key) > 0),
  task_id         UUID REFERENCES tasks (id) ON DELETE CASCADE,
  actor           TEXT NOT NULL CONSTRAINT task_events_actor_nonempty CHECK (length(actor) > 0),
  occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  payload         JSONB NOT NULL DEFAULT '{}',
  CONSTRAINT task_events_idempotency_key_unique UNIQUE (idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events (task_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_task_events_type_occurred ON task_events (type, occurred_at);

-- ---------------------------------------------------------------------
-- approvals -- mirrors ApprovalRecord. The raw one-time token is NEVER
-- stored; only sha256(token). payload_hash binds the decision to the exact
-- canonical payload that was shown to the operator.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS approvals (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id      UUID NOT NULL REFERENCES tasks (id) ON DELETE RESTRICT,
  action       TEXT NOT NULL CONSTRAINT approvals_action_valid CHECK (action IN ('publish_public_content','email_new_recipient','cold_outreach','payment','purchase','subscription','production_deploy','merge_main','destructive_db','file_delete','credential_change','firewall_change','activate_downloaded_skill')),
  description  TEXT NOT NULL CONSTRAINT approvals_description_nonempty CHECK (length(description) > 0),
  payload_hash TEXT NOT NULL CONSTRAINT approvals_payload_hash_sha256 CHECK (length(payload_hash) = 64),
  token_hash   TEXT NOT NULL CONSTRAINT approvals_token_hash_sha256 CHECK (length(token_hash) = 64),
  state        TEXT NOT NULL DEFAULT 'pending' CONSTRAINT approvals_state_valid CHECK (state IN ('pending','approved','rejected','expired','consumed')),
  requested_by TEXT NOT NULL CONSTRAINT approvals_requested_by_nonempty CHECK (length(requested_by) > 0),
  decided_by   TEXT,
  reason       TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,
  decided_at   TIMESTAMPTZ,
  CONSTRAINT approvals_no_self_approval CHECK (decided_by IS NULL OR decided_by <> requested_by),
  CONSTRAINT approvals_decided_fields_together CHECK ((decided_by IS NULL AND decided_at IS NULL) OR (decided_by IS NOT NULL AND decided_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_approvals_task ON approvals (task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_approvals_state_expires ON approvals (state, expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_approvals_token_hash ON approvals (token_hash);

-- ---------------------------------------------------------------------
-- audit_log -- append-only. Mirrors AuditRecord. UPDATE and DELETE are
-- revoked from the application role AND blocked by DO INSTEAD NOTHING
-- rules; see the PostgreSQL-only section at the bottom of this file.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit_log (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id   UUID NOT NULL,
  type       TEXT NOT NULL CONSTRAINT audit_log_type_valid CHECK (type IN ('task.received','task.state_changed','task.result','approval.requested','approval.decided','model.call','cost.recorded','health.check','incident.opened','incident.closed','backup.completed','restore.tested','emergency.stop','emergency.resume','policy.violation')),
  task_id    UUID REFERENCES tasks (id) ON DELETE RESTRICT,
  actor      TEXT NOT NULL CONSTRAINT audit_log_actor_nonempty CHECK (length(actor) > 0),
  summary    TEXT NOT NULL CONSTRAINT audit_log_summary_nonempty CHECK (length(summary) > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT audit_log_event_id_unique UNIQUE (event_id)
);

CREATE INDEX IF NOT EXISTS idx_audit_log_task ON audit_log (task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log (created_at);
CREATE INDEX IF NOT EXISTS idx_audit_log_type ON audit_log (type, created_at);

-- ---------------------------------------------------------------------
-- cost_ledger -- one row per model call. tasks.spent_usd is a materialised
-- sum of this table and is only ever incremented in the same transaction
-- as the ledger insert (packages/core/task-service.ts recordCost).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS cost_ledger (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id     UUID REFERENCES tasks (id) ON DELETE RESTRICT,
  alias       TEXT NOT NULL CONSTRAINT cost_ledger_alias_nonempty CHECK (length(alias) > 0),
  real_model  TEXT NOT NULL CONSTRAINT cost_ledger_real_model_nonempty CHECK (length(real_model) > 0),
  provider    TEXT NOT NULL CONSTRAINT cost_ledger_provider_valid CHECK (provider IN ('deepseek','dashscope','zai','moonshot','minimax','qianfan','ollama')),
  tokens_in   INTEGER NOT NULL DEFAULT 0 CONSTRAINT cost_ledger_tokens_in_nonneg CHECK (tokens_in >= 0),
  tokens_out  INTEGER NOT NULL DEFAULT 0 CONSTRAINT cost_ledger_tokens_out_nonneg CHECK (tokens_out >= 0),
  usd         NUMERIC(12,6) NOT NULL DEFAULT 0 CONSTRAINT cost_ledger_usd_nonneg CHECK (usd >= 0),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cost_ledger_task ON cost_ledger (task_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_cost_ledger_occurred ON cost_ledger (occurred_at);
CREATE INDEX IF NOT EXISTS idx_cost_ledger_provider_occurred ON cost_ledger (provider, occurred_at);

-- ---------------------------------------------------------------------
-- memory_records -- versioned, provenance-tracked, project-scoped memory.
-- Corrections insert a NEW row and stamp corrected_at / superseded_by on
-- the old one. History is never destroyed by a correction.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memory_records (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project         TEXT NOT NULL CONSTRAINT memory_project_nonempty CHECK (length(project) > 0),
  content         TEXT NOT NULL CONSTRAINT memory_content_nonempty CHECK (length(content) > 0),
  provenance      TEXT NOT NULL CONSTRAINT memory_provenance_nonempty CHECK (length(provenance) > 0),
  confidence      NUMERIC(4,3) NOT NULL CONSTRAINT memory_confidence_range CHECK (confidence >= 0 AND confidence <= 1),
  sensitivity     TEXT NOT NULL DEFAULT 'internal' CONSTRAINT memory_sensitivity_valid CHECK (sensitivity IN ('public','internal','confidential','secret')),
  created_by      TEXT NOT NULL CONSTRAINT memory_created_by_nonempty CHECK (length(created_by) > 0),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  corrected_at    TIMESTAMPTZ,
  deleted_at      TIMESTAMPTZ,
  retention_until TIMESTAMPTZ,
  -- Embedding for semantic retrieval. NULLABLE ON PURPOSE: no embedding provider is
  -- reachable in this build, so memory MUST stay insertable without one. Every row
  -- written so far has embedding IS NULL.
  --
  -- Dimension 1024 was chosen because it is the widest common general-purpose text
  -- embedding width across the permitted (Chinese-only) providers, so one column can
  -- hold vectors from either the hosted or the local model without a migration.
  -- UNVERIFIED: the exact per-model dimension was NOT read from provider documentation
  -- during this build. Confirm it before generating a single embedding; a mismatch is a
  -- schema migration, not a code change.
  -- Mirrored by EMBEDDING_DIMENSIONS in packages/core/memory-policy.ts, and asserted
  -- equal to it by packages/core/sql/dialect.test.ts so the two cannot drift.
  embedding       vector(1024),
  superseded_by   UUID REFERENCES memory_records (id) ON DELETE SET NULL,
  supersedes      UUID REFERENCES memory_records (id) ON DELETE SET NULL,
  version         INTEGER NOT NULL DEFAULT 1 CONSTRAINT memory_version_positive CHECK (version > 0),
  CONSTRAINT memory_corrected_has_successor CHECK ((corrected_at IS NULL AND superseded_by IS NULL) OR (corrected_at IS NOT NULL AND superseded_by IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_memory_project_live ON memory_records (project, created_at) WHERE deleted_at IS NULL AND corrected_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_memory_retention ON memory_records (retention_until) WHERE retention_until IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_memory_supersedes ON memory_records (supersedes) WHERE supersedes IS NOT NULL;

-- Approximate-nearest-neighbour index for cosine similarity over the embedding.
-- HNSW rather than IVFFlat: IVFFlat needs a representative population of rows to build
-- useful lists and this table is empty, whereas HNSW builds incrementally from the first
-- row. vector_cosine_ops because retrieval will compare direction, not magnitude.
-- Partial on `embedding IS NOT NULL` so unembedded rows cost nothing.
-- POSTGRES ONLY: SQLite has no vector access method, so toSqlite() strips this statement.
-- The exclusion is asserted BY NAME in packages/core/sql/dialect.test.ts -- it is not a
-- silent omission. Unrun: no PostgreSQL instance exists in this build.
CREATE INDEX IF NOT EXISTS idx_memory_embedding_hnsw ON memory_records
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64)
  WHERE embedding IS NOT NULL;

-- ---------------------------------------------------------------------
-- integrations -- the truthfulness matrix. A rendered UI is NOT a working
-- integration; classification is what may be reported to the operator.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS integrations (
  component            TEXT PRIMARY KEY CONSTRAINT integrations_component_nonempty CHECK (length(component) > 0),
  ui_status            TEXT NOT NULL DEFAULT 'absent' CONSTRAINT integrations_ui_status_valid CHECK (ui_status IN ('absent','partial','present')),
  backend_status       TEXT NOT NULL DEFAULT 'absent' CONSTRAINT integrations_backend_status_valid CHECK (backend_status IN ('absent','partial','present')),
  credential_status    TEXT NOT NULL DEFAULT 'absent' CONSTRAINT integrations_credential_status_valid CHECK (credential_status IN ('absent','present','invalid')),
  verified_local       BOOLEAN NOT NULL DEFAULT FALSE,
  verified_staging     BOOLEAN NOT NULL DEFAULT FALSE,
  verified_production  BOOLEAN NOT NULL DEFAULT FALSE,
  classification       TEXT NOT NULL DEFAULT 'not_implemented' CONSTRAINT integrations_classification_valid CHECK (classification IN ('production_verified','staging_verified','local_only','ui_only','mocked','blocked_credentials','blocked_provider','not_implemented')),
  notes                TEXT,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_integrations_classification ON integrations (classification);

-- ---------------------------------------------------------------------
-- dead_letters -- events that could not be processed after retries. Nothing
-- is silently dropped: every failure is quarantined with its payload.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dead_letters (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id       UUID,
  event_type     TEXT NOT NULL CONSTRAINT dead_letters_event_type_nonempty CHECK (length(event_type) > 0),
  task_id        UUID REFERENCES tasks (id) ON DELETE SET NULL,
  payload        JSONB NOT NULL DEFAULT '{}',
  failure_reason TEXT NOT NULL CONSTRAINT dead_letters_failure_reason_nonempty CHECK (length(failure_reason) > 0),
  attempts       INTEGER NOT NULL DEFAULT 1 CONSTRAINT dead_letters_attempts_positive CHECK (attempts > 0),
  quarantined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_dead_letters_quarantined ON dead_letters (quarantined_at);
CREATE INDEX IF NOT EXISTS idx_dead_letters_unresolved ON dead_letters (quarantined_at) WHERE resolved_at IS NULL;

-- =====================================================================
-- POSTGRESQL-ONLY SECTION -- least privilege, append-only enforcement, RLS.
--
-- Owner: C3 Security Policy Engineer.
-- Every statement below is real, runnable PostgreSQL. toSqlite() in
-- packages/core/sql/dialect.ts strips this entire section (GRANT / REVOKE /
-- CREATE ROLE / CREATE RULE / CREATE POLICY / ALTER ... ROW LEVEL SECURITY /
-- CREATE EXTENSION) because SQLite has no equivalent.
--
-- HONESTY NOTE: none of the statements below are executed by any test in
-- this build. They have never run against a live PostgreSQL instance here.
-- Treat them as reviewed-but-unverified until Phase 1 provisions Postgres.
-- =====================================================================

-- Application role. Owns no objects, cannot log in directly (peer/proxy only).
CREATE ROLE mk_app NOLOGIN;
GRANT USAGE ON SCHEMA public TO mk_app;

-- tasks: the app may read, insert and advance state, but never delete.
GRANT SELECT, INSERT, UPDATE ON tasks TO mk_app;
REVOKE DELETE ON tasks FROM mk_app;

-- task_events: append-only.
GRANT SELECT, INSERT ON task_events TO mk_app;
REVOKE UPDATE, DELETE ON task_events FROM mk_app;

-- approvals: state transitions are updates; rows are never removed.
GRANT SELECT, INSERT, UPDATE ON approvals TO mk_app;
REVOKE DELETE ON approvals FROM mk_app;

-- audit_log: append-only. This is the primary integrity guarantee.
GRANT SELECT, INSERT ON audit_log TO mk_app;
REVOKE UPDATE, DELETE ON audit_log FROM mk_app;

-- cost_ledger: append-only. Money is never rewritten.
GRANT SELECT, INSERT ON cost_ledger TO mk_app;
REVOKE UPDATE, DELETE ON cost_ledger FROM mk_app;

-- memory_records: soft delete only; hard DELETE is revoked.
GRANT SELECT, INSERT, UPDATE ON memory_records TO mk_app;
REVOKE DELETE ON memory_records FROM mk_app;

-- integrations: operational matrix, fully writable by the app.
GRANT SELECT, INSERT, UPDATE ON integrations TO mk_app;
REVOKE DELETE ON integrations FROM mk_app;

-- dead_letters: the app quarantines and resolves, never deletes evidence.
GRANT SELECT, INSERT, UPDATE ON dead_letters TO mk_app;
REVOKE DELETE ON dead_letters FROM mk_app;

-- Defence in depth: even a compromised superuser path is refused by rules.
CREATE RULE audit_log_no_update AS ON UPDATE TO audit_log DO INSTEAD NOTHING;
CREATE RULE audit_log_no_delete AS ON DELETE TO audit_log DO INSTEAD NOTHING;
CREATE RULE task_events_no_update AS ON UPDATE TO task_events DO INSTEAD NOTHING;
CREATE RULE task_events_no_delete AS ON DELETE TO task_events DO INSTEAD NOTHING;
CREATE RULE cost_ledger_no_update AS ON UPDATE TO cost_ledger DO INSTEAD NOTHING;
CREATE RULE cost_ledger_no_delete AS ON DELETE TO cost_ledger DO INSTEAD NOTHING;

-- Row level security. The app sets mk.operator / mk.project per request via
-- SET LOCAL, so a leaked query cannot read another operator's tasks or
-- another project's memory. FORCE applies RLS to the table owner too.
ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY tasks_operator_select ON tasks FOR SELECT TO mk_app
  USING (operator = current_setting('mk.operator', true));
CREATE POLICY tasks_operator_insert ON tasks FOR INSERT TO mk_app
  WITH CHECK (operator = current_setting('mk.operator', true));
CREATE POLICY tasks_operator_update ON tasks FOR UPDATE TO mk_app
  USING (operator = current_setting('mk.operator', true))
  WITH CHECK (operator = current_setting('mk.operator', true));

ALTER TABLE memory_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_records FORCE ROW LEVEL SECURITY;
CREATE POLICY memory_project_select ON memory_records FOR SELECT TO mk_app
  USING (project = current_setting('mk.project', true) AND deleted_at IS NULL);
CREATE POLICY memory_project_insert ON memory_records FOR INSERT TO mk_app
  WITH CHECK (project = current_setting('mk.project', true));
CREATE POLICY memory_project_update ON memory_records FOR UPDATE TO mk_app
  USING (project = current_setting('mk.project', true))
  WITH CHECK (project = current_setting('mk.project', true));

ALTER TABLE approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE approvals FORCE ROW LEVEL SECURITY;
CREATE POLICY approvals_task_scope ON approvals FOR ALL TO mk_app
  USING (task_id IN (SELECT id FROM tasks WHERE operator = current_setting('mk.operator', true)));

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY audit_log_insert_only ON audit_log FOR INSERT TO mk_app WITH CHECK (true);
CREATE POLICY audit_log_read_own ON audit_log FOR SELECT TO mk_app
  USING (task_id IS NULL OR task_id IN (SELECT id FROM tasks WHERE operator = current_setting('mk.operator', true)));
