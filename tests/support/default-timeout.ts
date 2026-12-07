import { setDefaultTimeout } from 'bun:test';
import assert from 'node:assert/strict';
import rein from '../../.rein.json';

const timeout = Number(rein.testArgs[rein.testArgs.indexOf('--timeout') + 1]);
assert(Number.isInteger(timeout) && timeout > 0, '.rein.jsonのtestArgsに--timeoutの値が必要です');
setDefaultTimeout(timeout);
