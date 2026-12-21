import { realpathSync } from 'node:fs';
import { tryRead } from './values.ts';
import { isAbsolute, resolve } from 'node:path';

function withoutHereDocs(command: string) {
  const pending: string[] = [];
  const lines: string[] = [];
  for (const line of command.split('\n')) {
    if (pending.length > 0) {
      if (line.replace(/^\t+/, '') === pending[0]) {
        pending.shift();
      }
      continue;
    }
    lines.push(line);
    for (const match of line.matchAll(/(?<!<)<<-?\s*(['"]?)([^\s'"<>;&|()]+)\1/g)) {
      pending.push(String(match[2]));
    }
  }
  return lines.join('\n');
}

function* splitCommands(command: string) {
  const tokens = /&&|\|\||[;&|\n]|#[^\n]*|(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s;&|'"\\])+/g;
  let words: string[] = [];
  for (const [word] of withoutHereDocs(command).matchAll(tokens)) {
    if (/^[;&|\n]/.test(word)) {
      yield { words, separator: word };
      words = [];
    } else if (!word.startsWith('#')) {
      words.push(word);
    }
  }
  yield { words, separator: '' };
}

function* commands(command: string) {
  for (const { words, separator } of splitCommands(command)) {
    if (!words.length) {
      continue;
    }
    const redirected = stripAssignments(words);
    stripCommand(words);
    yield { words, separator, redirected };
  }
}

function literal(word: string | undefined) {
  if (word === undefined) {
    return undefined;
  }
  if (/^'[^']+'$/.test(word) || /^"[^"$`\\]+"$/.test(word)) {
    return word.slice(1, -1);
  }
  return /^[\p{L}\p{M}\p{N}._@%+,=:/-]+$/u.test(word) ? word : undefined;
}

function changeDirectory(cwd: string | undefined, words: string[], separator: string) {
  const path = literal(words[1]);
  if (
    words[0] !== 'cd' ||
    cwd === undefined ||
    path === undefined ||
    path.startsWith('-') ||
    words.length !== 2 ||
    (separator !== '&&' && separator !== '')
  ) {
    return undefined;
  }
  return resolve(cwd, path);
}

function gitTarget(cwd: string | undefined, args: string[]) {
  let directory = cwd;
  while (args[0] === '-C') {
    args.shift();
    const path = literal(args.shift());
    if (path === undefined || directory === undefined) {
      return { directory: undefined, direct: false };
    }
    directory = isAbsolute(path) ? path : directory + '/' + path;
  }
  return { directory, direct: args[0] === 'commit' };
}

function indirectMove(words: string[]) {
  const [program = '', ...args] = words;
  if (!/(?:^|\/)(?:bash|zsh|sh|dash|eval)$/.test(program)) {
    return false;
  }
  const script = args.join(' ');
  return /\b(?:cd|pushd|popd)\b|\bgit\s+-C\b/.test(script) && /\bcommit\b/.test(script);
}

function differentDirectory(selected: string | undefined, directory: string) {
  if (selected === undefined || selected === directory) {
    return false;
  }
  return tryRead(() => realpathSync(selected) === realpathSync(directory)) !== true;
}

function commandTarget(cwd: string | undefined, words: string[]) {
  if (words.at(0) !== 'env') {
    return executableTarget(cwd, words);
  }
  words.shift();
  while (words[0] === '-u' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(words[1] ?? '')) {
    words.splice(0, 2);
  }
  if ((words[0] ?? '').startsWith('-')) {
    return /\bgit\b.*\bcommit\b/.test(words.join(' '))
      ? { directory: undefined, direct: false }
      : undefined;
  }
  return executableTarget(stripAssignments(words) ? undefined : cwd, words);
}

function executableTarget(cwd: string | undefined, words: string[]) {
  const [program, ...args] = words;
  const executable = literal(program) ?? '';
  if (executable === 'git' || (isAbsolute(executable) && executable.endsWith('/git'))) {
    const target = gitTarget(cwd, args);
    if (target.direct) {
      return target;
    }
    if (args.includes('commit')) {
      const redirected = args.some(
        (arg) => arg === '-C' || /^--(?:git-dir|work-tree)(?:=|$)/.test(arg),
      );
      return { directory: redirected ? undefined : target.directory, direct: false };
    }
  }
  if (indirectMove(words) || (cwd === undefined && /\bgit\s+commit\b/.test(words.join(' ')))) {
    return { directory: undefined, direct: false };
  }
  return undefined;
}

function stripCommand(words: string[]) {
  if (words.at(0) !== 'command') {
    return;
  }
  words.shift();
  if (words.at(0) === '-p') {
    words.shift();
  }
  if (words[0] === '--') {
    words.shift();
  }
}

function stripAssignments(words: string[]) {
  let redirected = false;
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] ?? '')) {
    redirected ||= /^GIT_(DIR|WORK_TREE)=/.test(words[0] ?? '');
    words.shift();
  }
  return redirected;
}

function isMove(words: string[]) {
  return /^\(*(?:cd|pushd|popd)$/.test(words[0] ?? '');
}

function beforeMove(cwd: string, path: string, suffix: string) {
  if (path.split('/').includes('..')) {
    return undefined;
  }
  return suffix === '/' ? cwd : resolve(cwd).slice(0, -suffix.length) || '/';
}

export function unpairedMove(cwd: string, command: string) {
  const steps = [...commands(command)];
  const moves = steps.filter(({ words }) => isMove(words));
  const [move] = moves;
  if (!move) {
    return undefined;
  }
  if (steps.length === moves.length) {
    return 'only';
  }
  const path = literal(move.words[1]);
  const destination = changeDirectory(cwd, move.words, move.separator);
  if (moves.length !== 1 || destination === undefined || path === undefined) {
    return 'uncertain';
  }
  if (isAbsolute(path)) {
    return 'resolve';
  }
  const suffix = resolve('/', path);
  const candidate = tryRead(() => realpathSync(destination));
  if (suffix === '/' || resolve(cwd).endsWith(suffix)) {
    if (candidate !== undefined && candidate !== tryRead(() => realpathSync(cwd))) {
      return 'uncertain';
    }
    return { before: beforeMove(cwd, path, suffix) };
  }
  return candidate === undefined ? 'uncertain' : 'resolve';
}

export function commitTarget(
  cwd: string,
  command: string,
  arrived?: { before: string | undefined },
) {
  let current = arrived ? arrived.before : cwd;
  let destination: string | undefined;
  let selected: string | undefined;
  let direct = false;
  for (const { words, separator, redirected } of commands(command)) {
    if (isMove(words)) {
      current = arrived ? cwd : changeDirectory(current, words, separator);
      destination = current;
      continue;
    }
    const target = commandTarget(redirected ? undefined : current, words);
    if (!target) {
      continue;
    }
    if (target.directory === undefined || differentDirectory(selected, target.directory)) {
      return undefined;
    }
    selected = target.directory;
    direct ||= target.direct;
  }
  return { directory: selected ?? current ?? cwd, direct, destination };
}
