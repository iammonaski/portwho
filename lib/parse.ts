import { basename } from 'node:path';

export interface Listener {
  port: number;
  address: string | null;
  pid: number | null;
  command: string | null;
  user: string | null;
  uid: number | null;
}

export interface ParsedArgs {
  port: number | null;
  kill: boolean;
  help: boolean;
}

export interface SocketEntry {
  port: number;
  inode: number;
}

export interface ProcessNameSources {
  exe?: string | null;
  argv0?: string | null;
  command?: string | null;
}

/**
 * Parse a port argument. Returns a number 1-65535, or null if invalid.
 * Deliberately strict: only plain decimal digits are accepted.
 */
export function parsePort(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value);
  if (!/^[0-9]+$/.test(text)) return null;
  const port = Number(text);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

/**
 * Parse the CLI arguments (without node/bun and script path).
 * Throws on unknown options, extra arguments, or an invalid port.
 */
export function parseArgs(argv: string[]): ParsedArgs {
  const options: ParsedArgs = { port: null, kill: false, help: false };
  const positional: string[] = [];

  for (const arg of argv) {
    if (arg === '--kill') {
      options.kill = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length > 1) {
    throw new Error('expected at most one port');
  }
  if (options.help) return options;
  if (positional.length === 0) {
    if (options.kill) throw new Error('--kill needs a port, e.g. portwho 3000 --kill');
    return options;
  }

  const port = parsePort(positional[0]);
  if (port === null) {
    throw new Error(`invalid port "${positional[0]}" (expected an integer from 1 to 65535)`);
  }
  options.port = port;
  return options;
}

/**
 * Split an lsof NAME field such as "127.0.0.1:3000", "*:3000",
 * "[::1]:631" or "[::]:5432" into { address, port }.
 * Returns null when the name has no numeric port.
 */
export function parseListenerName(name: unknown): { address: string; port: number } | null {
  if (typeof name !== 'string') return null;
  const colon = name.lastIndexOf(':');
  if (colon === -1) return null;

  const port = parsePort(name.slice(colon + 1));
  if (port === null) return null;

  let address = name.slice(0, colon);
  if (address.startsWith('[') && address.endsWith(']')) {
    address = address.slice(1, -1);
  }
  return { address, port };
}

/**
 * Parse the machine-readable output of
 * `lsof -nP -w -iTCP -sTCP:LISTEN -F pcuLn`.
 *
 * lsof prints one record per field, grouped by process:
 *   p<pid> c<command> u<uid> L<login> n<name>
 * A process with several sockets repeats its name line per socket
 * (and may repeat the p/c/u/L group). Returns listener objects.
 */
export function parseLsofFields(text: string): Listener[] {
  const listeners: Listener[] = [];
  let process: { pid: number | null; command: string | null; user: string | null; uid: number | null } = {
    pid: null,
    command: null,
    user: null,
    uid: null,
  };

  for (const line of String(text).split('\n')) {
    if (line.length < 2) continue;
    const field = line[0];
    const value = line.slice(1);

    switch (field) {
      case 'p': {
        const pid = Number(value);
        process = {
          pid: Number.isInteger(pid) && pid > 0 ? pid : null,
          command: null,
          user: null,
          uid: null,
        };
        break;
      }
      case 'c':
        process.command = value;
        break;
      case 'u': {
        const uid = Number(value);
        process.uid = Number.isInteger(uid) ? uid : null;
        break;
      }
      case 'L':
        process.user = value;
        break;
      case 'n': {
        const parsed = parseListenerName(value);
        if (parsed === null) break;
        listeners.push({
          port: parsed.port,
          address: parsed.address,
          pid: process.pid,
          command: process.command,
          user: process.user,
          uid: process.uid,
        });
        break;
      }
      default:
        // fd, type, state and any other fields are not needed.
        break;
    }
  }

  return listeners;
}

/**
 * Parse /proc/net/tcp or /proc/net/tcp6 and return the LISTEN sockets
 * (state 0A) as { port, inode }. This works without root, unlike lsof,
 * which hides sockets owned by other users and skips some processes.
 */
export function parseProcNet(text: string): SocketEntry[] {
  const entries: SocketEntry[] = [];

  for (const line of String(text).split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10) continue;
    if (fields[3] !== '0A') continue;

    const colon = fields[1].lastIndexOf(':');
    if (colon === -1) continue;

    const port = parseInt(fields[1].slice(colon + 1), 16);
    const inode = Number(fields[9]);
    if (!Number.isInteger(port) || !Number.isInteger(inode) || inode <= 0) continue;

    entries.push({ port, inode });
  }

  return entries;
}

/**
 * Decide which kernel socket inodes need an owner lookup. lsof is the
 * primary source, but it can miss individual processes (and hides
 * sockets owned by other users). Whenever the kernel reports more
 * distinct sockets for a port than lsof reported listeners, every
 * socket on that port is looked up via /proc.
 */
export function planSocketLookup(kernel: SocketEntry[], listeners: Listener[]): number[] {
  const inodesByPort = new Map<number, Set<number>>();
  for (const entry of kernel) {
    let inodes = inodesByPort.get(entry.port);
    if (!inodes) {
      inodes = new Set();
      inodesByPort.set(entry.port, inodes);
    }
    inodes.add(entry.inode);
  }

  const seenByPort = new Map<number, Set<string>>();
  for (const listener of listeners) {
    const key = `${listener.pid ?? 'unknown'}:${listener.address ?? ''}`;
    let seen = seenByPort.get(listener.port);
    if (!seen) {
      seen = new Set();
      seenByPort.set(listener.port, seen);
    }
    seen.add(key);
  }

  const inodes: number[] = [];
  for (const [port, portInodes] of inodesByPort) {
    if (portInodes.size > (seenByPort.get(port)?.size ?? 0)) {
      inodes.push(...portInodes);
    }
  }
  return inodes;
}

/**
 * Extract the real UID from the contents of /proc/<pid>/status.
 */
export function parseProcStatusUid(text: string): number | null {
  const match = /^Uid:\s+(\d+)/m.exec(String(text));
  return match ? Number(match[1]) : null;
}

/**
 * Read the process state (field 3) from /proc/<pid>/stat. The comm
 * field may contain spaces and parentheses, so split after the last ')'.
 */
export function parseProcStatState(text: string): string | null {
  const close = String(text).lastIndexOf(')');
  if (close === -1) return null;

  const fields = String(text).slice(close + 1).trim().split(/\s+/);
  const state = fields[0];
  return state && /^[A-Z]$/.test(state) ? state : null;
}

/**
 * Read the process start time (field 22) from /proc/<pid>/stat. The
 * comm field may contain spaces and parentheses, so split after the
 * last ')'. Returns null when the line is malformed.
 */
export function parseProcStatStartTime(text: string): string | null {
  const close = String(text).lastIndexOf(')');
  if (close === -1) return null;

  const fields = String(text).slice(close + 1).trim().split(/\s+/);
  const starttime = fields[19]; // state is field 3, starttime is field 22
  if (!starttime || !/^\d+$/.test(starttime)) return null;
  return starttime;
}

/**
 * Resolve a UID to a login name using the contents of /etc/passwd.
 * Returns null when the user is not listed there.
 */
export function parsePasswdUser(text: string, uid: number): string | null {
  for (const line of String(text).split('\n')) {
    const fields = line.split(':');
    if (fields.length >= 3 && fields[2] === String(uid)) return fields[0];
  }
  return null;
}

/**
 * Split a /proc/<pid>/cmdline buffer into its argument list.
 * Arguments are NUL-separated; they may themselves contain newlines.
 */
export function parseCmdline(buffer: Buffer | string): string[] {
  const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer);
  if (text.length === 0) return [];

  const parts = text.split('\0');
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

/**
 * Join arguments into a single display line, collapsing embedded
 * newlines and tabs so the command stays on one line. Trailing empty
 * arguments are dropped: Node overwrites its argv area with NUL bytes
 * when process.title is set, which otherwise leaves a run of spaces.
 */
export function formatCommand(args: string[]): string {
  const trimmed = [...args];
  while (trimmed.length > 0 && trimmed[trimmed.length - 1] === '') trimmed.pop();
  return trimmed.map((arg) => arg.replace(/[\r\n\t]+/g, ' ')).join(' ');
}

/**
 * Choose a process name from the executable path, argv[0], or lsof's
 * COMMAND field, in that order. Returns null when nothing is usable.
 */
export function processNameFrom({ exe, argv0, command }: ProcessNameSources = {}): string | null {
  const fromExe = exe ? basename(exe.replace(/ \(deleted\)$/, '')) : '';
  if (fromExe) return fromExe;

  const fromArgv0 = argv0 ? basename(argv0) : '';
  if (fromArgv0) return fromArgv0;

  return command || null;
}
