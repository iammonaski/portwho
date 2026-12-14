#!/usr/bin/env node
import readline from 'node:readline';

import { parseArgs, type Listener, type ParsedArgs } from '../lib/parse.ts';
import {
  collectListeners,
  isAlive,
  isListeningByKernel,
  readProcessDetails,
  readProcessStartTime,
} from '../lib/system.ts';

const EXIT_OK = 0;
const EXIT_NOT_FOUND = 1;
const EXIT_ERROR = 2;

const USAGE = `Usage:
  portwho                 List listening TCP ports with the owning process
  portwho <port>          Show the PID, process, command and user for <port>
  portwho <port> --kill   Show them, ask for confirmation, then terminate

Options:
  -h, --help              Show this help

Exit codes: 0 success, 1 nothing listening, 2 error or bad input.`;

interface ProcessEntry {
  pid: number | null;
  user: string | null;
  command: string | null;
}

function printList(listeners: Listener[]): void {
  const rows = new Map<string, [number, number | null, string, string]>();
  for (const listener of listeners) {
    const key = `${listener.port}:${listener.pid}`;
    if (!rows.has(key)) {
      const details = readProcessDetails(listener.pid);
      rows.set(key, [
        listener.port,
        listener.pid,
        details.name || listener.command || '(unknown)',
        listener.user || String(listener.uid ?? '-'),
      ]);
    }
  }

  const sorted = [...rows.values()].sort((a, b) => a[0] - b[0] || (a[1] ?? 0) - (b[1] ?? 0));
  const header = ['PORT', 'PID', 'PROCESS', 'USER'];
  const widths = header.map((title, index) =>
    Math.max(title.length, ...sorted.map((row) => String(row[index]).length)),
  );

  const format = (cells: Array<string | number | null>): string =>
    cells
      .map((cell, index) => (index < 2 ? String(cell).padStart(widths[index]) : String(cell).padEnd(widths[index])))
      .join('  ')
      .trimEnd();

  console.log(format(header));
  for (const row of sorted) console.log(format(row));
}

function describePort(port: number, listeners: Listener[]): ProcessEntry[] {
  const byPid = new Map<number | null, ProcessEntry>();
  for (const listener of listeners) {
    const entry = byPid.get(listener.pid) ?? {
      pid: listener.pid,
      user: listener.user,
      command: listener.command,
    };
    if (listener.user) entry.user = listener.user;
    if (listener.command) entry.command = listener.command;
    byPid.set(listener.pid, entry);
  }

  const processes = [...byPid.values()];
  const noun = processes.length === 1 ? 'process' : 'processes';
  console.log(`Port ${port}: ${processes.length} ${noun}\n`);

  const labelWidth = 9;
  const line = (label: string, value: string | number): void =>
    console.log(`  ${label.padEnd(labelWidth)} ${value}`);

  processes.forEach((entry, index) => {
    const details = readProcessDetails(entry.pid);
    const name = details.name || entry.command || '(unknown)';
    const command = details.command ?? (details.denied ? '(not readable: permission denied)' : '(unknown)');

    if (index > 0) console.log('');
    line('PID', entry.pid ?? '(unknown)');
    line('Process', name);
    line('User', entry.user || '(unknown)');
    line('Command', command);
  });

  return processes;
}

function ask(question: string): Promise<string | null> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise<string | null>((resolve) => {
    let settled = false;
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    rl.question(question, finish);
    rl.once('close', () => finish(null));
  }).finally(() => rl.close());
}

async function terminate(port: number, listeners: Listener[]): Promise<number> {
  if (listeners.length === 0) {
    if (isListeningByKernel(port)) {
      console.error(
        `port ${port} is in use, but its owning process is not visible (permission denied).\n` +
          'Try running with sudo.',
      );
      return EXIT_ERROR;
    }
    console.log(`Nothing is listening on port ${port}.`);
    return EXIT_NOT_FOUND;
  }

  const processes = describePort(port, listeners);
  const pids = processes
    .map((entry) => entry.pid)
    .filter((pid): pid is number => pid !== null && Number.isInteger(pid) && pid > 0);

  if (pids.length === 0) {
    console.error('Cannot determine the PID to terminate.');
    return EXIT_ERROR;
  }

  const protectedPids = pids.filter((pid) => pid === 1 || pid === process.pid);
  if (protectedPids.length > 0) {
    const reasons = protectedPids.map((pid) => (pid === 1 ? 'PID 1 (init)' : `portwho itself (PID ${pid})`));
    console.error(`Refusing to terminate ${reasons.join(', ')}.`);
    return EXIT_ERROR;
  }

  // Capture start times before the prompt. After confirmation each PID
  // must still own the port and still be the same process.
  const targets = pids.map((pid) => ({ pid, startTime: readProcessStartTime(pid) }));

  const subject = pids.length === 1 ? `PID ${pids[0]}` : `${pids.length} processes (PIDs ${pids.join(', ')})`;
  const answer = await ask(`\nTerminate ${subject}? [y/N] `);
  if (answer === null || !/^(y|yes)$/i.test(answer.trim())) {
    console.log('Aborted; nothing was terminated.');
    return EXIT_OK;
  }

  const currentPids = new Set(collectListeners(port).map((listener) => listener.pid));
  const signalled: number[] = [];
  let failed = false;

  for (const target of targets) {
    const { pid } = target;

    if (!currentPids.has(pid)) {
      if (isAlive(pid)) {
        failed = true;
        console.error(`PID ${pid} no longer owns port ${port}; not signalling.`);
      } else {
        console.log(`PID ${pid} is already gone.`);
      }
      continue;
    }

    const currentStart = readProcessStartTime(pid);
    if (target.startTime !== null && currentStart !== null && target.startTime !== currentStart) {
      failed = true;
      console.error(`PID ${pid} was reused by another process; not signalling.`);
      continue;
    }

    try {
      process.kill(pid, 'SIGTERM');
      signalled.push(pid);
      console.log(`Sent SIGTERM to PID ${pid}.`);
    } catch (caught) {
      const error = caught as { code?: string; message: string };
      if (error.code === 'ESRCH') {
        console.log(`PID ${pid} is already gone.`);
      } else {
        failed = true;
        if (error.code === 'EPERM') {
          console.error(`Not allowed to terminate PID ${pid} (permission denied).`);
        } else {
          console.error(`Failed to terminate PID ${pid}: ${error.message}`);
        }
      }
    }
  }

  const deadline = Date.now() + 2000;
  while (signalled.some((pid) => isAlive(pid)) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  for (const pid of signalled) {
    if (isAlive(pid)) {
      failed = true;
      console.error(`PID ${pid} is still running.`);
    } else {
      console.log(`PID ${pid} has exited.`);
    }
  }

  return failed ? EXIT_ERROR : EXIT_OK;
}

function permissionDenied(port: number): number {
  console.error(
    `port ${port} is in use, but its owning process is not visible (permission denied).\n` +
      'Try running with sudo.',
  );
  return EXIT_ERROR;
}

async function main(): Promise<number> {
  let options: ParsedArgs;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`portwho: ${(error as Error).message}`);
    console.error(USAGE);
    return EXIT_ERROR;
  }

  if (options.help) {
    console.log(USAGE);
    return EXIT_OK;
  }

  try {
    if (options.port === null) {
      const listeners = collectListeners();
      if (listeners.length === 0) {
        console.log('No listening TCP ports found.');
      } else {
        printList(listeners);
      }
      return EXIT_OK;
    }

    const listeners = collectListeners(options.port);

    if (options.kill) {
      return await terminate(options.port, listeners);
    }

    if (listeners.length === 0) {
      if (isListeningByKernel(options.port)) return permissionDenied(options.port);
      console.log(`Nothing is listening on port ${options.port}.`);
      return EXIT_NOT_FOUND;
    }

    describePort(options.port, listeners);
    return EXIT_OK;
  } catch (error) {
    console.error(`portwho: ${(error as Error).message}`);
    return EXIT_ERROR;
  }
}

process.exitCode = await main();
