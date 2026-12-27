import { mock } from 'bun:test';
import * as fs from 'node:fs';
import fsObject from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tryRead } from './values.ts';

const { URL } = globalThis;
const originalKey = Symbol.for('rein.record-modules.original');

type Reader = (this: unknown, ...args: unknown[]) => unknown;
export type ReadListener = (
  name: string,
  args: unknown[],
) => void | ((result: unknown) => void | Promise<void>);

export function pathOf(target: unknown): string | undefined {
  if (typeof target === 'string') {
    return resolve(target);
  }
  if (target instanceof URL) {
    return target.protocol === 'file:' ? tryRead(() => fileURLToPath(target)) : undefined;
  }
  return target instanceof Uint8Array ? resolve(Buffer.from(target).toString()) : undefined;
}

export function isReader(value: unknown): value is Reader {
  return typeof value === 'function';
}

export function ownValue(target: unknown, key: PropertyKey): unknown {
  return Object.getOwnPropertyDescriptor(target, key)?.value;
}

export function wrappedReaders(target: unknown, names: string[], onRead: ReadListener) {
  const wrapped: Record<string, Reader> = {};
  for (const name of names) {
    const current = ownValue(target, name);
    if (!isReader(current)) {
      continue;
    }
    const unwrapped = ownValue(current, originalKey);
    const original = isReader(unwrapped) ? unwrapped : current;
    const wrapper: Reader = function (this: unknown, ...args: unknown[]) {
      const done = onRead(name, args);
      if (!done) {
        return original.apply(this, args);
      }
      const result = original.apply(this, args);
      return done(result) ?? result;
    };
    const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(original);
    delete descriptors.prototype;
    Object.defineProperties(wrapper, descriptors);
    wrapped[name] = Object.defineProperty(wrapper, originalKey, { value: original });
  }
  return wrapped;
}

export async function replaceFileSystem(onRead: ReadListener, names: string[]) {
  const syncReaders = wrappedReaders(fs, names, onRead);
  const promiseReaders = wrappedReaders(fsPromises, names, onRead);
  const promisesObject = fs.promises;
  Object.assign(promisesObject, promiseReaders);
  Object.assign(fsObject, syncReaders);
  const syncModule = () => ({ ...fs, ...syncReaders, promises: promisesObject, default: fsObject });
  const promisesModule = () => ({ ...fsPromises, ...promiseReaders, default: promisesObject });
  await Promise.all([
    ...['node:fs', 'fs'].map((name) => mock.module(name, syncModule)),
    ...['node:fs/promises', 'fs/promises'].map((name) => mock.module(name, promisesModule)),
  ]);
  return syncReaders.readFileSync;
}
