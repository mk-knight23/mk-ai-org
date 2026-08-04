/**
 * Reads and writes the integration matrix. Classification is always recomputed
 * from evidence by integration-policy.classify(), never accepted from the caller,
 * so no code path can record an inflated status.
 */

import type { SqlClient } from '../contracts/sql.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import type {
  CredentialStatus,
  IntegrationClassification,
  IntegrationEvidence,
  IntegrationRecord,
  PresenceStatus,
} from './integration-policy.ts';
import { classify } from './integration-policy.ts';

const COLUMNS = `component, ui_status, backend_status, credential_status, verified_local,
  verified_staging, verified_production, classification, notes, updated_at`;

function rowToIntegration(row: Record<string, unknown>): IntegrationRecord {
  return {
    component: String(row.component),
    ui_status: row.ui_status as PresenceStatus,
    backend_status: row.backend_status as PresenceStatus,
    credential_status: row.credential_status as CredentialStatus,
    verified_local: Number(row.verified_local) === 1,
    verified_staging: Number(row.verified_staging) === 1,
    verified_production: Number(row.verified_production) === 1,
    classification: row.classification as IntegrationClassification,
    notes: row.notes === null || row.notes === undefined ? null : String(row.notes),
    updated_at: String(row.updated_at),
  };
}

export class IntegrationService {
  #client: SqlClient;
  #clock: Clock;

  constructor(deps: { client: SqlClient; clock?: Clock }) {
    this.#client = deps.client;
    this.#clock = deps.clock ?? systemClock;
  }

  /** Inserts or replaces a component's evidence and recomputes its classification. */
  record(
    component: string,
    evidence: IntegrationEvidence,
    notes: string | null = null,
  ): IntegrationRecord {
    const classification = classify(evidence);
    const now = this.#clock.now();
    this.#client.run(
      `INSERT INTO integrations (component, ui_status, backend_status, credential_status,
         verified_local, verified_staging, verified_production, classification, notes, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (component) DO UPDATE SET
         ui_status = excluded.ui_status,
         backend_status = excluded.backend_status,
         credential_status = excluded.credential_status,
         verified_local = excluded.verified_local,
         verified_staging = excluded.verified_staging,
         verified_production = excluded.verified_production,
         classification = excluded.classification,
         notes = excluded.notes,
         updated_at = excluded.updated_at`,
      [
        component,
        evidence.ui_status,
        evidence.backend_status,
        evidence.credential_status,
        evidence.verified_local,
        evidence.verified_staging,
        evidence.verified_production,
        classification,
        notes,
        now,
      ],
    );
    const stored = this.get(component);
    if (stored === undefined) throw new Error(`integration ${component} vanished after upsert`);
    return stored;
  }

  get(component: string): IntegrationRecord | undefined {
    const row = this.#client.get<Record<string, unknown>>(
      `SELECT ${COLUMNS} FROM integrations WHERE component = ?`,
      [component],
    );
    return row === undefined ? undefined : rowToIntegration(row);
  }

  list(): IntegrationRecord[] {
    return this.#client
      .all<Record<string, unknown>>(`SELECT ${COLUMNS} FROM integrations ORDER BY component`)
      .map(rowToIntegration);
  }

  /** Components that must NOT be described as working to the operator. */
  listUnverified(): IntegrationRecord[] {
    return this.list().filter(
      (record) => record.classification !== 'production_verified' && record.classification !== 'staging_verified',
    );
  }
}
