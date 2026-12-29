import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { detectUnsupportedParams, getSupportedParams } from '../dist/utils/unsupportedParams.js';

test('detects unsupported parameters from Zod 4 object schemas', () => {
  const schema = z.object({
    path: z.string(),
    offset: z.number().optional(),
    length: z.number().optional(),
  });
  assert.deepEqual(getSupportedParams(schema), ['path', 'offset', 'length']);
  assert.deepEqual(
    detectUnsupportedParams({ path: 'file.txt', view_range: [1, 3], foo_bar: true }, schema),
    ['view_range', 'foo_bar'],
  );
});

test('unwraps Zod 4 optional object schemas', () => {
  const schema = z.object({ path: z.string(), offset: z.number().optional() }).optional();
  assert.deepEqual(getSupportedParams(schema), ['path', 'offset']);
  assert.deepEqual(detectUnsupportedParams({ path: 'file.txt', unknown: true }, schema), ['unknown']);
});
