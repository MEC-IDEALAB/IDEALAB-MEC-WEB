import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseValidationLedger, verifyValidationLedger } from './check-validation-ledger.mjs';

const expectedMigrations = [
  ['20261031103000', 'isolated_project_create_intent_v1', 'supabase/validation/20261031103000_isolated_project_create_intent_v1.sql'],
  ['20261031114500', 'isolated_project_create_intent_fk_index_v1', 'supabase/validation/20261031114500_isolated_project_create_intent_fk_index_v1.sql'],
  ['20261031133000', 'isolated_project_create_generation_v1', 'supabase/validation/20261031133000_isolated_project_create_generation_v1.sql'],
  ['20261031140000', 'isolated_project_create_write_gate_v1', 'supabase/validation/20261031140000_isolated_project_create_write_gate_v1.sql'],
  ['20261031153000', 'isolated_project_create_expected_actor_v1', 'supabase/validation/20261031153000_isolated_project_create_expected_actor_v1.sql'],
  ['20261031170000', 'isolated_project_account_bound_mutation_v1', 'supabase/validation/20261031170000_isolated_project_account_bound_mutation_v1.sql'],
];
const expectedTests = [
  'supabase/tests/database/mec_project_create_intent.test.sql',
  'supabase/tests/database/mec_project_expected_account_mutation.test.sql',
];
const manifestPath = 'supabase/validation/ledger/project-create-candidate-source.json';
const appliedLedgerPath = 'supabase/validation/ledger/project-create-applied.json';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const canonicalSourceBytes = bytes => Buffer.from(bytes.toString('utf8').replace(/\r\n?/g, '\n'), 'utf8');

export async function loadVerifiedProjectCreateSources(root = resolve(fileURLToPath(new URL('../', import.meta.url)))) {
  const manifest = JSON.parse(await readFile(join(root, manifestPath), 'utf8'));
  const archive = parseValidationLedger(await readFile(join(root, appliedLedgerPath), 'utf8'));
  const archived = verifyValidationLedger(archive);
  const lastArchivedVersion = archive.migrations.at(-1)?.version;

  if (manifest?.format_version !== 1 || manifest.status !== 'proposed-not-applied'
    || manifest.environment !== 'isolated-validation-only' || manifest.project_ref !== 'gvvqlfachzbufstzoiwi'
    || manifest.baseline?.ledger_file !== appliedLedgerPath || manifest.baseline.observed_on !== '2026-11-01'
    || manifest.baseline.last_archived_version !== lastArchivedVersion
    || manifest.baseline.fresh_read_required_before_application !== true
    || manifest.migrations?.length !== expectedMigrations.length
    || manifest.tests?.length !== expectedTests.length) {
    throw new Error('Unexpected project-create candidate identity, baseline, or file set.');
  }

  const migrations = [];
  for (let index = 0; index < expectedMigrations.length; index++) {
    const [version, name, file] = expectedMigrations[index];
    const entry = manifest.migrations[index];
    if (entry?.version !== version || entry.name !== name || entry.file !== file
      || entry.version <= lastArchivedVersion || (index > 0 && entry.version <= manifest.migrations[index - 1].version)) {
      throw new Error('Project-create candidate migrations are missing, reordered, or relabeled.');
    }
    const bytes = canonicalSourceBytes(await readFile(join(root, file)));
    if (bytes.length !== entry.utf8_bytes || digest(bytes) !== entry.sha256) {
      throw new Error(`Project-create candidate SQL fingerprint mismatch for ${version}.`);
    }
    migrations.push(bytes.toString('utf8'));
  }

  const tests = [];
  for (let index = 0; index < expectedTests.length; index++) {
    const file = expectedTests[index];
    const entry = manifest.tests[index];
    if (entry?.file !== file) throw new Error('Project-create candidate tests are missing or reordered.');
    const bytes = canonicalSourceBytes(await readFile(join(root, file)));
    if (bytes.length !== entry.utf8_bytes || digest(bytes) !== entry.sha256) {
      throw new Error(`Project-create candidate test fingerprint mismatch for ${file}.`);
    }
    tests.push(bytes.toString('utf8'));
  }

  return { manifest, migrations, tests, archived };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 2) throw new Error('This source checker accepts no arguments.');
    const { manifest, archived } = await loadVerifiedProjectCreateSources();
    console.log(`PASS: ${manifest.migrations.length} proposed migration sources and ${manifest.tests.length} tests match their exact UTF-8 fingerprints; ${archived.migrations} archived applied records remain independently valid. No SQL executed or live project checked.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Project-create source check failed.');
    process.exitCode = 1;
  }
}
