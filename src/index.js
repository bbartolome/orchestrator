// Orchestrator entry point. Later units add the engine. U0 only sets the stack.

export const APP_NAME = 'orchestrator';
export { createEngine } from './engine.js';
export { createGraphPort, makeOverlay, integrateOverlay, GRAPH_QUERY_TOOLS } from './graph-query.js';
export { applyChanges, createIndex, indexFiles } from './indexer.js';
