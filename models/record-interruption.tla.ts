import { replaceRecord } from '../src/record-publication.ts';

type Content = 'none' | 'old' | 'new';
type Stop = 'write' | 'beforeRename' | 'afterRename' | 'complete';
let initial: Content = 'none';
let interrupted: Stop = 'complete';
let leftover = false;

export function start(value: Content, staleTemp: boolean) {
  initial = value;
  leftover = staleTemp;
}

export function stop(at: Stop) {
  interrupted = at;
}

function save(files: Map<string, string>, value: string, at: Stop) {
  try {
    replaceRecord('record', value, {
      read: (path) => files.get(path),
      remove: (path) => {
        files.delete(path);
      },
      write(path, data) {
        if (at === 'write') {
          files.set(path, 'partial');
          throw 'interrupt';
        }
        files.set(path, data);
      },
      rename(from, to) {
        if (at === 'beforeRename') throw 'interrupt';
        files.set(to, files.get(from) ?? 'invalid');
        files.delete(from);
        if (at === 'afterRename') throw 'interrupt';
      },
    });
  } catch (error) {
    if (error !== 'interrupt') throw error;
  }
}

export function wholeFileOrPrevious() {
  const files = new Map<string, string>();
  if (initial !== 'none') files.set('record', initial);
  if (leftover) files.set('record.tmp', 'partial');
  save(files, 'new', interrupted);
  const expected = interrupted === 'write' || interrupted === 'beforeRename' ? initial : 'new';
  if ((files.get('record') ?? 'none') !== expected || files.has('record.tmp')) return false;
  save(files, 'retry', 'complete');
  return files.get('record') === 'retry' && !files.has('record.tmp');
}
