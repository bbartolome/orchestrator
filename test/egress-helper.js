// Test helper (U17, decision P6; migrated in U19). The egress setting now comes from the settings events of the record (U19, spec 10.7
// bullet 5). A test writes its setting into the record, once, and then creates the engine with the repository id that the setting names.
// Test setup only: it changes no expected result.
import { SETTINGS_EVENT } from '../src/egress-store.js';
import { settingsCaseId } from '../src/profiles.js';

// The repository id of every engine test (decision d).
export const TEST_REPO = 'test-repo';

// The local setting that the old per-engine option gave: every role local, and no content class may go to a cloud model. Frozen. The
// fixture keeps its old shape, { setting, modelKinds }, so a test can pass a different one to storeEgress.
export const localEgress = Object.freeze({
  setting: Object.freeze({ cloud: Object.freeze([]) }),
  modelKinds: Object.freeze({ triage: 'local', gauge: 'local', propose: 'local', code: 'local' }),
});

// Writes the egress setting and the kind of each role into the record for TEST_REPO, as one mixed settings.changed event, and returns the
// options that name the repository. It writes only when the record holds no settings event for TEST_REPO yet, so a second engine on the
// same record, or on a reopened one, adds nothing. The result is spread into createEngine: createEngine({ ...storeEgress(record), record, ports }).
export function storeEgress(record, egress = localEgress) {
  const caseId = settingsCaseId(TEST_REPO);
  if (record.byCase(caseId).length === 0) {
    record.append({
      caseId,
      type: SETTINGS_EVENT,
      actor: { kind: 'user' },
      payload: { repositoryId: TEST_REPO, profile: 'mixed', setting: egress.setting, kinds: egress.modelKinds },
    });
  }
  return { repositoryId: TEST_REPO };
}
