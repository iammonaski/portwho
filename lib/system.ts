import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import {
  formatCommand,
  parseCmdline,
  parseLsofFields,
  parsePasswdUser,
  parseProcNet,
  parseProcStatStartTime,
  parseProcStatState,
  parseProcStatusUid,
  planSocketLookup,
  processNameFrom,
  type Listener,
  type SocketEntry,
} from './parse.ts';

export class ToolError extends Error {}

export interface ProcessDetails {
  name: string | null;
  command: string | null;
  denied: boolean;
}

interface ExecFailure extends Error {
  code?: string;
  status?: number | null;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
}

const LSOF_FIELDS = 'pcuLn';
let passwdText: string | undefined;

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string }).code;
}

function runLsof(args: string[]): string {
  try {
    // execFile, not a shell: the port is a validated integer inside a
    // single fixed argument and user input never reaches a command line.
    return execFileSync('lsof', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (caught) {
    const error = caught as ExecFailure;
    if (error.code === 'ENOENT') {
      throw new ToolError('lsof was not found in PATH.');
    }

    const stderr = String(error.stderr ?? '').trim();
    const partial = typeof error.stdout === 'string' ? error.stdout : '';
    // lsof exits 1 when nothing matches; that is not an error for us.
    if (error.status === 1 && partial) return partial;
    if (error.status === 1 && !stderr) return '';

    throw new ToolError(`lsof failed: ${stderr || error.message}`);
  }
}

/**
 * Return every listening TCP socket as
 * { port, address, pid, command, user, uid }. When `port` is given,
 * only that port is queried.
 */
export function listListeners(port?: number): Listener[] {
  const args = ['-nP', '-w', `-iTCP${port === undefined ? '' : `:${port}`}`, '-sTCP:LISTEN', '-F', LSOF_FIELDS];
  return parseLsofFields(runLsof(args));
}

/** Read LISTEN sockets from the kernel's /proc tables. */
export function readKernelListeners(): SocketEntry[] {
  const entries: SocketEntry[] = [];
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      entries.push(...parseProcNet(readFileSync(file, 'utf8')));
    } catch {
      // /proc/net/tcp6 is absent when IPv6 is disabled.
    }
  }
  return entries;
}

/**
 * Map socket inodes to the PIDs that hold them by scanning /proc.
 * Sockets of other users are unreadable and simply stay unmapped.
 */
export function findSocketOwners(inodes: Iterable<number>): Map<number, number> {
  const wanted = new Set(inodes);
  const owners = new Map<number, number>();
  let remaining = wanted.size;
  if (remaining === 0) return owners;

  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return owners;
  }

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;

    let fds: string[];
    try {
      fds = readdirSync(`/proc/${entry}/fd`);
    } catch {
      continue;
    }

    for (const fd of fds) {
      let target: string;
      try {
        target = readlinkSync(`/proc/${entry}/fd/${fd}`);
      } catch {
        continue;
      }
      if (!target.startsWith('socket:[')) continue;

      const inode = Number(target.slice(8, -1));
      if (!wanted.has(inode) || owners.has(inode)) continue;

      owners.set(inode, Number(entry));
      if (--remaining === 0) return owners;
    }
  }

  return owners;
}

/**
 * lsof 4.99 silently skips processes whose thread name contains an
 * unbalanced parenthesis (for example "next-server (v1"). Fill those
 * sockets in from /proc, which needs no special privileges. This also
 * covers mixed views: a port where lsof sees some owners but not all.
 */
export function collectListeners(port?: number): Listener[] {
  const listeners = listListeners(port);
  const kernel = readKernelListeners().filter((entry) => port === undefined || entry.port === port);
  if (kernel.length === 0) return listeners;

  const inodes = planSocketLookup(kernel, listeners);
  if (inodes.length === 0) return listeners;

  const owners = findSocketOwners(inodes);
  const scanned = new Set(inodes);
  const lsofPids = new Map<number, Set<number | null>>();
  for (const listener of listeners) {
    let pids = lsofPids.get(listener.port);
    if (!pids) {
      pids = new Set();
      lsofPids.set(listener.port, pids);
    }
    pids.add(listener.pid);
  }

  const seen = new Set<string>();
  const extra: Listener[] = [];

  for (const entry of kernel) {
    if (!scanned.has(entry.inode)) continue;

    const pid = owners.get(entry.inode);
    if (!pid) continue;
    if (lsofPids.get(entry.port)?.has(pid)) continue;

    const key = `${entry.port}:${pid}`;
    if (seen.has(key)) continue;
    seen.add(key);

    extra.push({
      port: entry.port,
      address: null,
      pid,
      command: null,
      user: readUserForPid(pid),
      uid: null,
    });
  }

  return listeners.concat(extra);
}

/** Read the process name and full command line for a PID from /proc. */
export function readProcessDetails(pid: number | null): ProcessDetails {
  let exe: string | null = null;
  let argv: string[] | null = null;
  let denied = false;

  if (!pid) return { name: null, command: null, denied };

  try {
    exe = readlinkSync(`/proc/${pid}/exe`);
  } catch (error) {
    if (errorCode(error) === 'EACCES' || errorCode(error) === 'EPERM') denied = true;
  }

  try {
    argv = parseCmdline(readFileSync(`/proc/${pid}/cmdline`));
  } catch (error) {
    if (errorCode(error) === 'EACCES' || errorCode(error) === 'EPERM') denied = true;
  }

  const command = argv && argv.length > 0 ? formatCommand(argv) : null;
  const name = processNameFrom({ exe, argv0: argv?.[0] });
  return { name, command, denied };
}

/** Resolve the login name of a process from /proc and /etc/passwd. */
export function readUserForPid(pid: number): string | null {
  try {
    const uid = parseProcStatusUid(readFileSync(`/proc/${pid}/status`, 'utf8'));
    if (uid === null) return null;
    passwdText ??= readFileSync('/etc/passwd', 'utf8');
    return parsePasswdUser(passwdText, uid) || String(uid);
  } catch {
    return null;
  }
}

/** Read a process's start time; used to detect PID reuse. */
export function readProcessStartTime(pid: number): string | null {
  try {
    return parseProcStatStartTime(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Ask the kernel whether any socket is listening on `port`. Works for
 * sockets owned by other users, where lsof reports nothing at all.
 */
export function isListeningByKernel(port: number): boolean {
  return readKernelListeners().some((entry) => entry.port === port);
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }

  // A zombie still answers signal 0 but has already exited; its parent
  // may simply not have reaped it yet (for example while blocked in a
  // synchronous call). Treat it as gone.
  try {
    const state = parseProcStatState(readFileSync(`/proc/${pid}/stat`, 'utf8'));
    return state !== 'Z' && state !== 'X';
  } catch {
    return true;
  }
}
