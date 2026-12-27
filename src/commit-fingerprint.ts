import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  type Stats,
  closeSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
} from 'node:fs';
import { join } from 'node:path';
import { gitOutput, gitPathList } from './git.ts';
import { sha256, nonblank } from './values.ts';

type Inventory = { paths: Set<string>; links: Map<string, TreeEntry> };

type TreeEntry = { mode: string; oid: string };

export const listFiles = ['ls-files', '--cached', '--others', '--exclude-standard', '-z'];

export function inventory(top: string, staged: boolean): Inventory | undefined {
  const rows = gitPathList(top, staged ? [...listFiles, '-t', '--stage'] : listFiles);
  if (!rows || !rows.length) {
    return undefined;
  }
  const links = new Map<string, TreeEntry>();
  if (!staged) {
    return { paths: new Set(rows), links };
  }
  const paths = new Set<string>();
  for (const row of rows) {
    if (row.startsWith('? ')) {
      paths.add(row.slice(2));
      continue;
    }
    const match = /^H (\d{6}) ([a-f0-9]+) 0\t/.exec(row);
    if (!match) {
      return undefined;
    }
    const path = row.slice(match[0].length);
    paths.add(path);
    if (match[1] === '160000' && match[2] !== undefined) {
      links.set(path, { mode: match[1], oid: match[2] });
    }
  }
  return { paths, links };
}

function blobHash(oid: string, size: number) {
  return createHash(oid.length === 40 ? 'sha1' : 'sha256').update(`blob ${size}\0`);
}

function fileDigest(path: string, stat: Stats, buffer: Buffer, entry?: TreeEntry) {
  const mode = (stat.mode & 0o100) === 0 ? '100644' : '100755';
  if (entry && entry.mode !== mode) {
    return undefined;
  }
  const { size } = stat;
  const oid = entry?.oid;
  const blob = oid === undefined ? undefined : blobHash(oid, size);
  const fd = openSync(path, 'r');
  try {
    let count = readSync(fd, buffer, 0, buffer.length, null);
    if (!entry && count === size && count < buffer.length) {
      return sha256(buffer.subarray(0, count));
    }
    const hash = createHash('sha256');
    let total = 0;
    while (count > 0) {
      const chunk = buffer.subarray(0, count);
      hash.update(chunk);
      blob?.update(chunk);
      total += count;
      count = readSync(fd, buffer, 0, buffer.length, null);
    }
    if (total !== size) {
      throw new Error(`読み取り中にファイルサイズが変わりました: ${path}`);
    }
    return blob?.digest('hex') === oid ? hash.digest('hex') : undefined;
  } finally {
    closeSync(fd);
  }
}

function linkDigest(path: string, entry?: TreeEntry) {
  const target = readlinkSync(path, 'buffer');
  if (
    entry &&
    (entry.mode !== '120000' ||
      blobHash(entry.oid, target.length).update(target).digest('hex') !== entry.oid)
  ) {
    return undefined;
  }
  return target.toString('base64');
}

function commitTree(top: string, sha: string) {
  const tree = new Map<string, TreeEntry>();
  const rows = gitPathList(top, ['ls-tree', '-rz', sha]);
  if (!rows) {
    return undefined;
  }
  for (const row of rows) {
    const tab = row.indexOf('\t');
    const [mode, type, oid] = row.slice(0, tab).split(' ');
    if (
      tab < 0 ||
      (type !== 'blob' && !(type === 'commit' && mode === '160000')) ||
      !nonblank(mode) ||
      !nonblank(oid)
    ) {
      return undefined;
    }
    tree.set(row.slice(tab + 1), { mode, oid });
  }
  return tree;
}

function submoduleFiles(
  root: string,
  tree: Map<string, TreeEntry>,
  buffer: Buffer,
  prefix = '',
): string | undefined {
  const hash = createHash('sha256');
  const names = readdirSync(join(root, prefix), { encoding: 'buffer' });
  if (!names.every(isUtf8)) {
    return undefined;
  }
  for (const name of names.map((bytes) => bytes.toString('utf8')).sort()) {
    if (name === '.git' && !prefix) {
      continue;
    }
    const path = prefix + name;
    const full = join(root, path);
    const stat = lstatSync(full);
    if (name === '.git' || (!stat.isDirectory() && !stat.isFile())) {
      return undefined;
    }
    const digest = stat.isDirectory()
      ? submoduleFiles(root, tree, buffer, path + '/')
      : fileDigest(full, stat, buffer, tree.get(path));
    if (digest === undefined) {
      return undefined;
    }
    hash.update(JSON.stringify([name, stat.mode, digest]));
    if (stat.isFile()) {
      tree.delete(path);
    }
  }
  return hash.digest('hex');
}

function submoduleDigest(root: string, buffer: Buffer, entry?: TreeEntry) {
  if (entry?.mode !== '160000') {
    return undefined;
  }
  const metadata = lstatSync(join(root, '.git'), { throwIfNoEntry: false });
  if (!metadata || (!metadata.isFile() && !metadata.isDirectory()) || realpathSync(root) !== root) {
    return undefined;
  }
  const status = gitOutput(root, [
    '--no-optional-locks',
    '-c',
    'core.fsmonitor=false',
    'status',
    '--porcelain=v2',
    '--branch',
    '-z',
    '--untracked-files=all',
    '--ignore-submodules=none',
  ]);
  const oid = status?.match(/^# branch\.oid ([a-f0-9]+)\0(?:# [^\0]*\0)*$/)?.[1];
  if (oid !== entry.oid) {
    return undefined;
  }
  const files = commitTree(root, oid);
  if (!files) {
    return undefined;
  }
  const digest = submoduleFiles(root, files, buffer);
  return digest !== undefined && files.size === 0 ? [status, digest] : undefined;
}

function pathDigest(top: string, path: string, stat: Stats, buffer: Buffer, entry?: TreeEntry) {
  const full = join(top, path);
  if (stat.isSymbolicLink()) {
    const target = linkDigest(full, entry);
    return target === undefined ? undefined : ['link', target];
  }
  if (stat.isFile()) {
    const content = fileDigest(full, stat, buffer, entry);
    return content === undefined ? undefined : ['file', stat.mode & 0o111, content];
  }
  return stat.isDirectory() ? submoduleDigest(full, buffer, entry) : undefined;
}

export function fingerprint(top: string, files: Inventory, tree = files.links) {
  const buffer = Buffer.alloc(256 * 1024);
  const paths = [...files.paths].sort();
  const hash = createHash('sha256');
  for (const path of paths) {
    const full = join(top, path);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat) {
      continue;
    }
    const digest = pathDigest(top, path, stat, buffer, tree.get(path));
    if (digest === undefined) {
      return undefined;
    }
    hash.update(JSON.stringify([path, digest]));
    tree.delete(path);
  }
  return tree.size === 0 ? hash.digest('hex') : undefined;
}

export function committedFingerprint(
  top: string,
  sha: string,
  changed: Set<string>,
  files: Inventory,
) {
  if (
    gitOutput(top, [
      'diff',
      '--cached',
      '--quiet',
      '--no-ext-diff',
      '--ignore-submodules=none',
      sha,
      '--',
    ]) !== ''
  ) {
    return undefined;
  }
  const tree = commitTree(top, sha);
  if (!tree) {
    return undefined;
  }
  for (const path of changed) {
    if (!tree.has(path) && lstatSync(join(top, path), { throwIfNoEntry: false })) {
      return undefined;
    }
  }
  return fingerprint(top, files, tree);
}
