import { appendFileSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import {
  type ReadListener,
  replaceFileSystem,
  ownValue,
  isReader,
  pathOf,
  wrappedReaders,
} from './fs-interception.ts';

export type ProbeFault = 'repeat' | 'copy' | 'output' | 'value';
export type ProbeTarget = { fault: ProbeFault; site: string } | { fault: 'observe' };

function trackCopy(destinations: Set<string>): ReadListener {
  return (name, args) => {
    const target = pathOf(args[1]);
    if (target === undefined) {
      return undefined;
    }
    const copied = () => {
      destinations.add(target);
    };
    const callback = args.at(-1);
    if (isReader(callback)) {
      args[args.length - 1] = function (this: unknown, ...values: unknown[]) {
        if (values[0] === null || values[0] === undefined) {
          copied();
        }
        return callback.apply(this, values);
      };
      return undefined;
    }
    if (name.endsWith('Sync')) {
      return copied;
    }
    return (result) => (result instanceof Promise ? result.then(copied) : undefined);
  };
}

export async function probeChild(command: string[], probe: ProbeTarget, log: string, file: string) {
  const { fault } = probe;
  const destinations = new Set<string>();
  const trackCopies = fault === 'copy' || fault === 'observe';
  if (trackCopies) {
    await replaceFileSystem(trackCopy(destinations), ['cp', 'cpSync', 'copyFile', 'copyFileSync']);
  }
  function usesCopy(cwd: string, env: unknown, args: unknown[]) {
    if (process.platform !== 'win32') {
      readFileSync(log + '.copies', 'utf8')
        .split('\0')
        .filter(Boolean)
        .forEach((path) => destinations.add(resolve(path)));
    }
    const paths = new Set([cwd]);
    for (const value of args) {
      if (typeof value === 'string') {
        const path = value.replace(/^--[^=]+=/, '');
        if (path.includes(sep)) {
          paths.add(resolve(cwd, path));
        }
      }
    }
    if (typeof env === 'object' && env !== null) {
      for (const [key, value] of Object.entries(env)) {
        if (value !== process.env[key] && typeof value === 'string' && isAbsolute(value)) {
          paths.add(resolve(value));
        }
      }
    }
    return destinations.values().some((target) => {
      const state = statSync(target, { throwIfNoEntry: false });
      if (state === undefined) {
        return false;
      }
      if (state.isDirectory()) {
        return paths.values().some((path) => path === target || path.startsWith(target + sep));
      }
      return paths.has(target) || (dirname(target) !== cwd && paths.has(dirname(target)));
    });
  }
  let calls = 0;
  function shouldInject(copied: boolean) {
    const positions = callPositions(file);
    const site = positions.join('/');
    if (probe.fault === 'observe') {
      appendFileSync(log, JSON.stringify({ site, copied }) + '\n');
      return false;
    }
    if (
      probe.site !== site &&
      !positions.some((position) => position.split(':')[0] === probe.site)
    ) {
      return false;
    }
    calls++;
    return !((fault === 'repeat' && calls === 1) || (fault === 'copy' && !copied));
  }
  const intercept: ReadListener = (_, args) => {
    const first = args[0];
    const options = (Array.isArray(first) ? args[1] : first) ?? {};
    const argv: unknown = Array.isArray(first) ? first : ownValue(first, 'cmd');
    if (!Array.isArray(argv)) {
      return undefined;
    }
    const cwd = pathOf(ownValue(options, 'cwd')) ?? process.cwd();
    const values: unknown[] = argv;
    const [executable] = values;
    function replace(cmd: unknown[]) {
      args[0] = Array.isArray(first) ? cmd : { ...Object(first), cmd };
    }
    if (executable !== process.execPath) {
      return trackCopies ? externalCopy(values, cwd, destinations, log, replace) : undefined;
    }
    const argsAfterScript = childArguments(values, command, cwd);
    if (!argsAfterScript) {
      return undefined;
    }
    if (!shouldInject(trackCopies && usesCopy(cwd, ownValue(options, 'env'), argsAfterScript))) {
      return undefined;
    }
    let cmd: unknown[];
    if (fault === 'output' || fault === 'value') {
      cmd = [process.execPath, '--preload=' + log + '.ts', ...values.slice(1)];
    } else {
      appendFileSync(log, '1');
      cmd = [process.execPath, '--no-env-file', '-e', 'process.exit(1)'];
    }
    replace(cmd);
    return undefined;
  };
  Object.assign(Bun, wrappedReaders(Bun, ['spawn', 'spawnSync'], intercept));
}

function shellCopy(argv: unknown[], cwd: string, log: string) {
  const [shell, option, code] = argv;
  if (
    process.platform === 'win32' ||
    (shell !== 'sh' && shell !== '/bin/sh' && shell !== '/usr/bin/sh') ||
    typeof option !== 'string'
  ) {
    return undefined;
  }
  const source = option === '-c' ? code : shellFile(option, cwd);
  if (typeof source !== 'string' || !source.includes('/cp')) {
    return undefined;
  }
  const commands = source.replace(/^#!\/bin\/sh\r?\n/, '').split(/(&&|;|\n)/);
  const wrapper = join(dirname(log), 'bin', 'absolute-cp').replaceAll("'", "'\\''");
  for (let i = 0; i < commands.length; i += 2) {
    const part = commands[i] ?? '';
    if (!simpleCommand(part)) {
      return undefined;
    }
    commands[i] = part.replace(
      /^([ \t]*)(\/(?:usr\/)?bin\/cp)(?=[ \t])/,
      (_, space: string, cp: string) => space + "'" + wrapper + "' " + cp,
    );
  }
  const rewritten = commands.join('');
  if (rewritten.includes("'" + wrapper + "' ")) {
    return [shell, '-c', rewritten, ...argv.slice(option === '-c' ? 3 : 1)];
  }
  return undefined;
}

function simpleCommand(part: string) {
  const words = part.trim().split(/[ \t]+/);
  return words.every(
    (word) => /^(?:[a-zA-Z0-9_./-]+|"\$[0-9]"|"[a-zA-Z0-9_./-]+")$/.test(word) || word === '',
  );
}

function shellFile(option: string, cwd: string) {
  if (option.startsWith('-')) {
    return undefined;
  }
  const path = resolve(cwd, option);
  const stat = statSync(path, { throwIfNoEntry: false });
  if (stat !== undefined && stat.isFile() && stat.size < 65536) {
    return readFileSync(path, 'utf8');
  }
  return undefined;
}

function externalCopy(
  argv: unknown[],
  cwd: string,
  destinations: Set<string>,
  log: string,
  replace: (cmd: unknown[]) => void,
) {
  const shell = shellCopy(argv, cwd, log);
  if (shell) {
    replace(shell);
    return undefined;
  }
  const [executable] = argv;
  const to = argv.at(-1);
  if (
    (executable !== 'cp' && executable !== '/bin/cp' && executable !== '/usr/bin/cp') ||
    typeof to !== 'string' ||
    argv.length < 3
  ) {
    return undefined;
  }
  const destination = resolve(cwd, to);
  const copied = (code: unknown) => {
    if (code === 0) {
      destinations.add(destination);
    }
  };
  return (result: unknown) => {
    if (typeof result !== 'object' || result === null) {
      return;
    }
    if ('exited' in result && result.exited instanceof Promise) {
      void result.exited.then(copied, () => {});
    } else if ('exitCode' in result) {
      copied(result.exitCode);
    }
  };
}

function callPositions(file: string) {
  return (new Error().stack ?? '').split('\n').flatMap((row) => {
    const offset = row.lastIndexOf(file + ':');
    if (offset < 0) {
      return [];
    }
    const match = /^(\d+:\d+)\)?$/.exec(row.slice(offset + file.length + 1));
    return match?.[1] === undefined ? [] : [match[1]];
  });
}

function childArguments(values: unknown[], command: string[], cwd: string) {
  const index = values.findIndex(
    (value, i) => i > 0 && typeof value === 'string' && !value.startsWith('-'),
  );
  const entry = values[index];
  if (
    typeof entry !== 'string' ||
    resolve(cwd, entry) !== command[0] ||
    !command.slice(1).every((value, i) => values[index + i + 1] === value)
  ) {
    return undefined;
  }
  return values.slice(index + 1);
}

function incompleteScalar(text: string) {
  const prefix = text.trim();
  return (
    /^["0-9-]/.test(prefix) || ['null', 'true', 'false'].some((word) => word.startsWith(prefix))
  );
}

export function probeJson(log: string) {
  const decoder = new TextDecoder();
  const write = process.stdout.write.bind(process.stdout);
  let pending = '';
  function frame(text: string) {
    let output = '';
    for (const part of text.split(/(?<=\n)/)) {
      pending += part;
      const structured = /^\s*[[{]/.test(pending);
      if (structured ? /[}\]]\s*$/.test(part) : part.endsWith('\n') || !incompleteScalar(pending)) {
        const changed = changeJson(pending, log);
        if (changed !== undefined || !structured) {
          output += changed ?? pending;
          pending = '';
        }
      }
    }
    return output;
  }
  const change: ReadListener = (_, args) => {
    const [data] = args;
    if (typeof data === 'string') {
      args[0] = frame(data);
    } else if (data instanceof Uint8Array) {
      args[0] = Buffer.from(frame(decoder.decode(data, { stream: true })));
    }
  };
  process.once('exit', () => {
    pending += decoder.decode();
    if (pending) {
      write(changeJson(pending, log) ?? pending);
    }
  });
  Object.assign(
    console,
    wrappedReaders(console, ['log'], (_, args) => {
      const [value] = args;
      if (
        args.length === 1 &&
        (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string')
      ) {
        args[0] = frame(String(value) + '\n').replace(/\n$/, '');
      }
    }),
  );
  Object.assign(process.stdout, wrappedReaders(process.stdout, ['write'], change));
}

function changeJson(text: string, log: string) {
  try {
    JSON.parse(text);
  } catch {
    return undefined;
  }
  const changed = text.replace(
    /"(?:\\.|[^"\\])*"(?:\s*:)?|true|false|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
    (token) => {
      if (token.endsWith(':')) {
        return token;
      }
      if (token.startsWith('"')) {
        return token.slice(0, -1) + '!"';
      }
      if (token === 'true') {
        return 'false';
      }
      if (token === 'false') {
        return 'true';
      }
      return Number(token) === 0 ? '1' : '0';
    },
  );
  if (changed !== text) {
    appendFileSync(log, '1');
  }
  return changed;
}
