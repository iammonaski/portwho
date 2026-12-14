import net from 'node:net';

const [host = '127.0.0.1', portArg = '0', title] = process.argv.slice(2);

if (title) process.title = title;

const server = net.createServer((socket) => socket.end());

server.on('error', (error) => {
  console.error(error.message);
  process.exit(1);
});

server.listen(Number(portArg), host, () => {
  const address = server.address();
  if (address === null || typeof address === 'string') {
    console.error('unexpected server address');
    process.exit(1);
  }
  console.log(JSON.stringify({ pid: process.pid, port: address.port, host }));
});
