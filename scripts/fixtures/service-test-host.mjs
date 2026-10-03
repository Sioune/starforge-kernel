import { createServer } from 'node:http';
const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ ok: process.argv[3] !== 'unhealthy', pid: process.pid }));
});
if (process.argv[3] === 'exit') process.exit(7);
server.listen(Number(process.argv[2]), '127.0.0.1');
