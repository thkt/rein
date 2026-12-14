import assert from 'node:assert/strict';
import { queryVitestGraph } from './vitest.ts';

const dir = process.argv[1];
assert(dir !== undefined && dir !== '');
await queryVitestGraph(dir);
