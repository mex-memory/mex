import { test } from 'node:test';
import assert from 'node:assert/strict';
import { total } from '../src/total.mjs';

test('adds', () => assert.equal(total(1, 2), 3));
