// Code criteria of the plan slot (spec 9.3). Code runs them before the gauge (spec 10.3 bullet 3). Each check
// returns null when it passes, or { values } with the placeholder values of its criterion's coach text when it
// fails. fillCoachText renders the fixed coach text from those values: no model writes a coach prompt (spec 10.3).
//
// Pure: no module dependency, no I/O, no clock, no randomness, no network call. The work items come from the
// caller, already checked against the plan slot body (src/slot-contracts.js).

export const COACH_LIST_CAP = 10; // max list items rendered in a coach text
export const COACH_VALUE_CAP = 200; // max characters of any one value rendered

// Each file of the plan that the code graph does not hold. hasFile(path) is called once per distinct path. The
// caller must pass a function that returns a boolean: this function treats any truthy value as present. The engine's
// port wrapper (codeVerdict in src/engine.js) enforces a boolean and throws on anything else.
export function checkPlanFilesInGraph(workItems, hasFile) {
  const seen = new Set();
  const list = [];
  for (const item of workItems) {
    for (const path of item.files) {
      if (seen.has(path)) continue;
      seen.add(path);
      if (!hasFile(path)) list.push(path);
    }
  }
  return list.length === 0 ? null : { values: { list } };
}

// Each requirement id that no work item covers, in requirement order. A covers id that is not a requirement is ignored.
export function checkPlanCriteriaCovered(workItems, requirementIds) {
  const covered = new Set();
  for (const item of workItems) {
    for (const id of item.covers) covered.add(id);
  }
  const list = [...new Set(requirementIds)].filter((id) => !covered.has(id));
  return list.length === 0 ? null : { values: { list } };
}

// Depth-first walk of the dependency graph (an edge from an item to each of its dependsOn ids). A dependsOn id that
// is no work item is ignored. A back edge to an id on the stack is a cycle, written as the stack path from that id
// to the item, followed by that id. The check reports at least one cycle for each cyclic group and never the same
// cycle twice; it does not list every cycle. The check's pass or fail is exact.
export function checkPlanNoCycles(workItems) {
  const dependsOn = new Map();
  for (const item of workItems) {
    if (!dependsOn.has(item.id)) dependsOn.set(item.id, item.dependsOn);
  }
  const known = (id) => dependsOn.has(id);
  const done = new Set();
  const onStack = new Set();
  const stack = [];
  const cycles = [];

  const visit = (id) => {
    onStack.add(id);
    stack.push(id);
    for (const target of dependsOn.get(id).filter(known)) {
      if (onStack.has(target)) {
        const cycle = [...stack.slice(stack.indexOf(target)), target].join(' -> ');
        if (!cycles.includes(cycle)) cycles.push(cycle);
      } else if (!done.has(target)) {
        visit(target);
      }
    }
    stack.pop();
    onStack.delete(id);
    done.add(id);
  };

  for (const id of dependsOn.keys()) {
    if (!done.has(id)) visit(id);
  }
  return cycles.length === 0 ? null : { values: { list: cycles } };
}

// A string longer than the cap keeps its first cap - 3 characters and '...'. Characters are code points, so a
// surrogate pair is never cut in two.
function capValue(text) {
  const chars = Array.from(text);
  return chars.length > COACH_VALUE_CAP ? chars.slice(0, COACH_VALUE_CAP - 3).join('') + '...' : text;
}

function renderValue(name, value) {
  if (typeof value === 'string') return capValue(value);
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    const shown = value.slice(0, COACH_LIST_CAP).map(capValue).join(', ');
    return value.length > COACH_LIST_CAP ? `${shown}, ... and ${value.length - COACH_LIST_CAP} more` : shown;
  }
  throw new TypeError('coach placeholder ' + name + ' must be a string or an array of strings');
}

// Renders each {name} token in one pass. The replacement is a function, so an inserted value is never scanned again.
// A token whose name is not declared is left as written. A declared name with no value throws.
export function fillCoachText(coachPrompt, values) {
  const { text, placeholders } = coachPrompt;
  return text.replace(/\{([a-z_]+)\}/g, (token, name) => {
    if (!placeholders.includes(name)) return token;
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    if (value === undefined) throw new Error('coach placeholder ' + name + ' has no value');
    return renderValue(name, value);
  });
}
