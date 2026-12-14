# portwho

`portwho` answers the question every developer asks when a port is already in use: *what is holding it?* Run it with no arguments to list every listening TCP port with its PID, process name and user. Run `portwho 3000` to see the full command behind a single port. Add `--kill` to terminate the owning process after a `y/N` prompt — never without confirmation.

Requires Node.js 22.18+ (native TypeScript type stripping) and `lsof`.

```sh
bun install
bun link

portwho              # list listening TCP ports
portwho 3000         # details for port 3000
portwho 3000 --kill  # details, ask y/N, then terminate
```

Built for and tested on Linux. It uses `lsof` plus `/proc`.

```
$ portwho
PORT     PID  PROCESS     USER
3000  107455  node        monaski
3773   29506  t3code      monaski
4182    3724  python3.14  monaski

$ portwho 3000
Port 3000: 1 process

  PID       107455
  Process   node
  User      monaski
  Command   next-server (v16.1.6)
```

## How it works

- Listening sockets come from
  `lsof -nP -w -iTCP -sTCP:LISTEN -F pcuLn`, executed with an argv array, never a
  shell. Only a validated integer port is interpolated, into one fixed argument.
- Process name is the executable's basename from `/proc/<pid>/exe`; the full
  command comes from `/proc/<pid>/cmdline`; the user comes from lsof, or from
  `/proc/<pid>/status` mapped through `/etc/passwd` for fallback entries.
- lsof 4.99 silently skips processes whose thread name contains an unbalanced
  parenthesis (e.g. `next-server (v1`). Whenever the kernel reports more
  sockets for a port than lsof listed, every socket on that port is looked up
  through `/proc/net/tcp{,6}` and `/proc/<pid>/fd`, so a port with mixed
  visibility still lists all of its owners.

## Behaviour

- `--kill` shows the details first, then asks `[y/N]`. Only `y` or `yes`
  proceeds; any other answer, or EOF, aborts without signalling anything.
- After confirmation it re-checks that each PID still owns the port and that
  its start time is unchanged, so a PID reused during the prompt is not
  signalled. PID 1 and portwho itself are refused.
- Termination is SIGTERM only; there is no SIGKILL escalation.
- Several processes on one port are all listed, and one confirmation signals
  each of them.
- A port held by a process invisible to you (another user's, without root)
  cannot be attributed: `portwho <port>` says so and suggests sudo, and `--kill`
  refuses. The plain list only shows processes it can attribute.
- Only integers from 1 to 65535 are accepted, and `--kill` requires a port.

Exit codes: `0` success (including a cancelled kill), `1` nothing listening,
`2` error, bad input, permission denied, a process that survived SIGTERM, or a
target that was no longer the same process at confirmation time.

## Tests

```sh
node --test             # or: bun run test
bun run typecheck
```

Unit tests cover lsof and `/proc` output parsing, command-line validation and
process-name selection. Integration tests start throwaway servers — including
two processes sharing a port and one lsof cannot see — and exercise listing,
detail output, confirmation and real termination. They need Linux and `lsof`.
