import { setDefaultTimeout } from 'bun:test';

export function useDefaultTimeout() {
  setDefaultTimeout(60_000);
}
