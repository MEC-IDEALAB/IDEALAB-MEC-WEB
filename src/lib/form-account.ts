/** Bind an already-rendered form to the freshly verified session identity.
 * This value is a consistency check, never a source of account authority. */
export function matchesFormAccount(form: FormData, verifiedId: string): boolean {
  return matchesUuidField(form, 'expected_account', verifiedId);
}

/** A recovery form is also bound to the exact freshly verified session. */
export function matchesFormRecoverySession(form: FormData, verifiedId: string): boolean {
  return matchesUuidField(form, 'expected_recovery_session', verifiedId);
}

function matchesUuidField(form: FormData, name: string, verifiedId: string): boolean {
  const values = form.getAll(name);
  return values.length === 1 && matchesExpectedAccountId(values[0], verifiedId);
}

/** A rendered account ID is only a stale-session guard; authority stays server-verified. */
export function matchesExpectedAccountId(expectedId: unknown, verifiedId: string): boolean {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return typeof expectedId === 'string' && uuid.exec(expectedId)?.[0] === expectedId &&
    uuid.exec(verifiedId)?.[0] === verifiedId && expectedId.toLowerCase() === verifiedId.toLowerCase();
}
