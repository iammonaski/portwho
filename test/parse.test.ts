import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  formatCommand,
  parseArgs,
  parseCmdline,
  parseListenerName,
  parseLsofFields,
  parsePasswdUser,
  parsePort,
  parseProcNet,
  parseProcStatStartTime,
  parseProcStatState,
  parseProcStatusUid,
  planSocketLookup,
  processNameFrom,
  type Listener,
} from '../lib/parse.ts';

test('parsePort accepts only integers from 1 to 65535', () => {
  assert.equal(parsePort('3000'), 3000);
  assert.equal(parsePort('1'), 1);
  assert.equal(parsePort('65535'), 65535);
  assert.equal(parsePort('0042'), 42);

  for (const bad of ['0', '65536', '-1', '3.5', 'abc', '', ' 3000', '3000 ', '1e3', '3000abc', '+3000', '0x1f']) {
    assert.equal(parsePort(bad), null, `expected ${JSON.stringify(bad)} to be rejected`);
  }
});

test('parseArgs handles the three command forms', () => {
  assert.deepEqual(parseArgs([]), { port: null, kill: false, help: false });
  assert.deepEqual(parseArgs(['3000']), { port: 3000, kill: false, help: false });
  assert.deepEqual(parseArgs(['3000', '--kill']), { port: 3000, kill: true, help: false });
  assert.deepEqual(parseArgs(['--kill', '3000']), { port: 3000, kill: true, help: false });
  assert.equal(parseArgs(['--help']).help, true);

  assert.throws(() => parseArgs(['--kill']), /needs a port/);
  assert.throws(() => parseArgs(['0']), /invalid port/);
  assert.throws(() => parseArgs(['3000', '4000']), /at most one port/);
  assert.throws(() => parseArgs(['--bogus']), /unknown option/);
});

test('parseListenerName splits IPv4, wildcard and IPv6 names', () => {
  assert.deepEqual(parseListenerName('127.0.0.1:45679'), { address: '127.0.0.1', port: 45679 });
  assert.deepEqual(parseListenerName('*:3000'), { address: '*', port: 3000 });
  assert.deepEqual(parseListenerName('[::1]:631'), { address: '::1', port: 631 });
  assert.deepEqual(parseListenerName('[::]:5432'), { address: '::', port: 5432 });

  for (const bad of ['', 'nonsense', '127.0.0.1:', '*:*', '127.0.0.1:99999']) {
    assert.equal(parseListenerName(bad), null, `expected ${JSON.stringify(bad)} to be rejected`);
  }
});

test('parseLsofFields groups process fields with each socket', () => {
  const fixture = [
    'p101',
    'cnode',
    'u1000',
    'Lalice',
    'n127.0.0.1:3000',
    'n[::1]:3000',
    'p202',
    'cpython3.14',
    'u1000',
    'Lbob',
    'n*:8080',
    '',
    'p101',
    'cnode',
    'u1000',
    'Lalice',
    'n[::]:3000',
    'f24',
    'TST=LISTEN',
    'nnot-an-address',
  ].join('\n');

  assert.deepEqual(parseLsofFields(fixture), [
    { port: 3000, address: '127.0.0.1', pid: 101, command: 'node', user: 'alice', uid: 1000 },
    { port: 3000, address: '::1', pid: 101, command: 'node', user: 'alice', uid: 1000 },
    { port: 8080, address: '*', pid: 202, command: 'python3.14', user: 'bob', uid: 1000 },
    { port: 3000, address: '::', pid: 101, command: 'node', user: 'alice', uid: 1000 },
  ]);
});

test('parseLsofFields returns nothing for empty output', () => {
  assert.deepEqual(parseLsofFields(''), []);
});

test('parseProcNet returns only LISTEN sockets with their inodes', () => {
  const fixture = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 123456 1 0000000000000000 100 0 0 10 0',
    '   1: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 789012 1 0000000000000000 100 0 0 10 0',
    '   2: 0100007F:1F90 00000000:0000 01 00000000:00000000 00:00000000 00000000  1000        0 345678 1 0000000000000000 100 0 0 10 0',
    '   3: 00000000000000000000000001000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 123456 1 0000000000000000 100 0 0 10 0',
  ].join('\n');

  assert.deepEqual(parseProcNet(fixture), [
    { port: 3000, inode: 123456 },
    { port: 22, inode: 789012 },
    { port: 3000, inode: 123456 },
  ]);
});

test('parseProcStatusUid reads the real UID', () => {
  assert.equal(parseProcStatusUid('Name:\tnode\nUid:\t1000\t1000\t1000\t1000\nGid:\t1000\n'), 1000);
  assert.equal(parseProcStatusUid('Name:\tnode\n'), null);
});

test('parseProcStatState reads the state field', () => {
  assert.equal(parseProcStatState('123 (node) S 1 2 3'), 'S');
  assert.equal(parseProcStatState('123 (next-server (v1) Z 1 2 3'), 'Z');
  assert.equal(parseProcStatState('garbage'), null);
});

test('parseProcStatStartTime reads field 22 despite parentheses in comm', () => {
  const rest = ['S', ...Array.from({ length: 18 }, (_, i) => String(i + 1)), '987654321'];
  assert.equal(parseProcStatStartTime(`123 (node) ${rest.join(' ')}`), '987654321');
  assert.equal(parseProcStatStartTime(`123 (next-server (v1) ${rest.join(' ')}`), '987654321');
  assert.equal(parseProcStatStartTime('not a stat line'), null);
  assert.equal(parseProcStatStartTime('123 (node) S 1 2 3'), null);
});

test('planSocketLookup asks for sockets lsof did not report', () => {
  const kernel = [
    { port: 3000, inode: 1 },
    { port: 3000, inode: 2 },
    { port: 3000, inode: 2 }, // same socket seen in /proc/net/tcp6
    { port: 4000, inode: 3 },
  ];
  const listener = (port: number, pid: number, address = '127.0.0.1'): Listener => ({
    port,
    address,
    pid,
    command: 'node',
    user: 'alice',
    uid: 1000,
  });

  // Nothing from lsof: every distinct inode must be looked up.
  assert.deepEqual(planSocketLookup(kernel, []), [1, 2, 3]);
  // lsof found only the process on 4000.
  assert.deepEqual(planSocketLookup(kernel, [listener(4000, 10)]), [1, 2]);
  // lsof sees every socket on both ports.
  assert.deepEqual(
    planSocketLookup(kernel, [listener(3000, 10), listener(3000, 11, '127.0.0.2'), listener(4000, 10)]),
    [],
  );
  // A duplicated lsof record is collapsed, so it does not look like a gap.
  assert.deepEqual(planSocketLookup([{ port: 3000, inode: 1 }], [listener(3000, 10), listener(3000, 10)]), []);
});

test('parsePasswdUser maps a UID to a login name', () => {
  const passwd = 'root:x:0:0:root:/root:/bin/bash\nmonaski:x:1000:1000::/home/monaski:/bin/bash\n';
  assert.equal(parsePasswdUser(passwd, 1000), 'monaski');
  assert.equal(parsePasswdUser(passwd, 9999), null);
});

test('parseCmdline splits NUL-separated arguments', () => {
  assert.deepEqual(parseCmdline(Buffer.from('node\0server.js\0--flag two\0')), ['node', 'server.js', '--flag two']);
  assert.deepEqual(parseCmdline(Buffer.from('node\0line one\nline two\0')), ['node', 'line one\nline two']);
  assert.deepEqual(parseCmdline(Buffer.from('')), []);
});

test('formatCommand collapses newlines and drops NUL padding', () => {
  assert.equal(formatCommand(['node', '-e', 'a\nb']), 'node -e a b');
  assert.equal(formatCommand(['next-server (v1', '', '', '']), 'next-server (v1');
  assert.equal(formatCommand([]), '');
});

test('processNameFrom prefers the executable basename', () => {
  assert.equal(processNameFrom({ exe: '/usr/bin/node', argv0: 'whatever', command: 'node-MainThread' }), 'node');
  assert.equal(processNameFrom({ exe: '/tmp/app (deleted)', argv0: '/tmp/app' }), 'app');
  assert.equal(processNameFrom({ argv0: './server.js' }), 'server.js');
  assert.equal(processNameFrom({ command: 'python3' }), 'python3');
  assert.equal(processNameFrom({}), null);
});
