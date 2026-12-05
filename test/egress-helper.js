// Test helper (U17, decision P6). It marks every model role as local, so that engine tests that build fake model ports pass the
// egress gate (spec 10.7 bullet 5). Test setup only: it changes no expected result.
export const localEgress = Object.freeze({
  setting: Object.freeze({ cloud: Object.freeze([]) }),
  modelKinds: Object.freeze({ triage: 'local', gauge: 'local', propose: 'local', code: 'local' }),
});
