import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import readline from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const cli = fileURLToPath(new URL('../bin/portwho.ts', import.meta.url));
const fixture = fileURLToPath(new URL('../fixtures/server.ts', import.meta.url));

interface ServerHandle {
  child: ChildProcess;
  pid: number;
  port: number;
  stop(): Promise<void>;
}

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], input?: string): CliResult {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: projectRoot,
    encoding: 'utf8',
    input,
    timeout: 15_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function waitForExit(child: ChildProcess, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`PID ${child.pid} did not exit within ${timeoutMs}ms`));
    }, timeoutMs);

    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };

    child.once('exit', done);
    if (child.exitCode !== null || child.signalCode !== null) done();
  });
}

async function startServer(host = '127.0.0.1', port = 0, title?: string): Promise<ServerHandle> {
  const args = [fixture, host, String(port)];
  if (title !== undefined) args.push(title);

  const child = spawn(process.execPath, args, {
    cwd: projectRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (!child.stdout) {
    child.kill('SIGTERM');
    throw new Error('fixture stdout was not piped');
  }
  const stdout = child.stdout;

  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const info = await new Promise<{ pid: number; port: number }>((resolve, reject) => {
    const rl = readline.createInterface({ input: stdout });
    let settled = false;

    const finish = (error: Error | null, value?: { pid: number; port: number }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      if (error) reject(error);
      else if (value) resolve(value);
    };

    const timer = setTimeout(() => finish(new Error(`fixture did not report a port: ${stderr}`)), 5000);

    child.once('error', (error) => finish(error));
    child.once('exit', (code) => {
      finish(new Error(`fixture exited with ${code} before reporting its port: ${stderr}`));
    });
    rl.once('line', (line) => {
      try {
        finish(null, JSON.parse(line) as { pid: number; port: number });
      } catch {
        finish(new Error(`unexpected fixture output: ${line}`));
      }
    });
  });

  return {
    child,
    pid: info.pid,
    port: info.port,
    async stop(): Promise<void> {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await waitForExit(child);
    },
  };
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return port;
}

test('shows PID, process, user and command for a port', async (t) => {
  const server = await startServer();
  t.after(() => server.stop());

  const result = runCli([String(server.port)]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`Port ${server.port}: 1 process`));
  assert.match(result.stdout, new RegExp(`\\b${server.pid}\\b`));
  assert.match(result.stdout, /Process\s+\S+/);
  assert.match(result.stdout, /User\s+\S+/);
  assert.match(result.stdout, /Command\s+.*fixtures\/server\.ts/);
});

test('lists listening ports with PID and process', async (t) => {
  const server = await startServer();
  t.after(() => server.stop());

  const result = runCli([]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^\s*PORT\s+PID\s+PROCESS\s+USER$/m);

  const row = result.stdout
    .split('\n')
    .find((line) => Number.parseInt(line.trim(), 10) === server.port);
  assert.ok(row, `expected port ${server.port} in:\n${result.stdout}`);
  assert.match(row, new RegExp(`\\b${server.pid}\\b`));
});

test('exits 1 when nothing is listening', async () => {
  const port = await freePort();
  const result = runCli([String(port)]);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, new RegExp(`Nothing is listening on port ${port}`));
});

test('rejects invalid ports with exit 2', () => {
  for (const arg of ['0', '65536', 'abc', '1.5']) {
    const result = runCli([arg]);
    assert.equal(result.status, 2, `expected exit 2 for ${JSON.stringify(arg)}`);
    assert.match(result.stderr, /portwho:/);
  }

  const noPort = runCli(['--kill']);
  assert.equal(noPort.status, 2);
});

test('--kill aborts without signalling unless confirmed', async (t) => {
  const server = await startServer();
  t.after(() => server.stop());

  for (const input of ['n\n', '\n', '']) {
    const result = runCli([String(server.port), '--kill'], input);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Aborted; nothing was terminated\./);
    assert.equal(isAlive(server.pid), true, 'server should still be running');
  }
});

test('--kill terminates after confirmation', async (t) => {
  const server = await startServer();
  t.after(() => server.stop());

  const result = runCli([String(server.port), '--kill'], 'y\n');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Sent SIGTERM/);
  assert.match(result.stdout, /has exited/);

  await waitForExit(server.child);
  assert.equal(isAlive(server.pid), false);

  const after = runCli([String(server.port)]);
  assert.equal(after.status, 1, after.stderr);
});

test('shows every process listening on one port', async (t) => {
  const first = await startServer('127.0.0.1', 0);
  const second = await startServer('127.0.0.2', first.port);
  t.after(async () => {
    await second.stop();
    await first.stop();
  });

  const result = runCli([String(first.port)]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /2 processes/);
  assert.match(result.stdout, new RegExp(`\\b${first.pid}\\b`));
  assert.match(result.stdout, new RegExp(`\\b${second.pid}\\b`));
});

test('merges in processes lsof does not see on a shared port', async (t) => {
  const visible = await startServer('127.0.0.1', 0);
  const hidden = await startServer('127.0.0.2', visible.port, 'next-server (v1');
  t.after(async () => {
    await hidden.stop();
    await visible.stop();
  });

  const result = runCli([String(visible.port)]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /2 processes/);
  assert.match(result.stdout, new RegExp(`\\b${visible.pid}\\b`));
  assert.match(result.stdout, new RegExp(`\\b${hidden.pid}\\b`));
});
