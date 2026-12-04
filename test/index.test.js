import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APP_NAME } from '../src/index.js';

test('exports the application name', () => {
  assert.equal(APP_NAME, 'orchestrator');
});
