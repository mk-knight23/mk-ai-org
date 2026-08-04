/**
 * The integration truthfulness matrix.
 *
 * A rendered button is not a working integration. `classification` is the ONLY
 * value that may be reported to the operator as status, and it is derived from the
 * evidence columns rather than typed in by hand -- so nothing can be claimed
 * "production verified" without the verified_production flag being set.
 *
 * NOT a Gate 0 frozen contract: owned by packages/core, cross-checked against the
 * CHECK constraints in sql/schema.sql by sql/dialect.test.ts.
 */

export const PRESENCE_STATUS = ['absent', 'partial', 'present'] as const;
export type PresenceStatus = (typeof PRESENCE_STATUS)[number];

export const CREDENTIAL_STATUS = ['absent', 'present', 'invalid'] as const;
export type CredentialStatus = (typeof CREDENTIAL_STATUS)[number];

export const INTEGRATION_CLASSIFICATIONS = [
  'production_verified',
  'staging_verified',
  'local_only',
  'ui_only',
  'mocked',
  'blocked_credentials',
  'blocked_provider',
  'not_implemented',
] as const;
export type IntegrationClassification = (typeof INTEGRATION_CLASSIFICATIONS)[number];

export interface IntegrationEvidence {
  readonly ui_status: PresenceStatus;
  readonly backend_status: PresenceStatus;
  readonly credential_status: CredentialStatus;
  readonly verified_local: boolean;
  readonly verified_staging: boolean;
  readonly verified_production: boolean;
}

export interface IntegrationRecord extends IntegrationEvidence {
  readonly component: string;
  readonly classification: IntegrationClassification;
  readonly notes: string | null;
  readonly updated_at: string;
}

/**
 * Derives the honest classification from evidence. Deliberately pessimistic:
 * the strongest claim requires the strongest evidence.
 */
export function classify(evidence: IntegrationEvidence): IntegrationClassification {
  if (evidence.verified_production) return 'production_verified';
  if (evidence.verified_staging) return 'staging_verified';
  if (evidence.verified_local) return 'local_only';
  if (evidence.credential_status === 'invalid') return 'blocked_credentials';
  if (evidence.backend_status === 'present' && evidence.credential_status === 'absent') {
    return 'blocked_credentials';
  }
  if (evidence.backend_status === 'partial') return 'mocked';
  if (evidence.ui_status !== 'absent' && evidence.backend_status === 'absent') return 'ui_only';
  return 'not_implemented';
}
