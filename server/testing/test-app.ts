import http from 'http';
import express, { Router } from 'express';

export const USER_A = 'alice@example.com';
export const USER_B = 'bob@example.com';
export const COLLABORATOR = 'carol@example.com';

const servers: http.Server[] = [];

/**
 * Serves an app for supertest until the spec file ends. Never hand supertest
 * the bare app: it listens on every address but connects to 127.0.0.1, and
 * macOS lets that share a port with a desktop app listening on 127.0.0.1 alone.
 * The other app then gets the request, and a random test fails. Listening on
 * 127.0.0.1 itself rules that out.
 */
export async function serveTestApp(app: express.Express): Promise<http.Server> {
  const server = http.createServer(app);
  await listen(server);
  return server;
}

function listen(server: http.Server): Promise<void> {
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', resolve);
  });
}

afterAll(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  })));
});

/**
 * Wraps a router in a minimal Express app for supertest, with the auth
 * middleware replaced by one that trusts an `x-test-user` header — so a test
 * can act as any user with `.set('x-test-user', USER_B)`. Call it at the top
 * level of a spec; the server starts before the first test.
 */
export function makeTestApp(basePath: string, router: Router): http.Server {
  const app = express();
  // Matches the real app's raised limit so a test can post a long chapter.
  app.use(express.json({ limit: '5mb' }));
  app.use((req, _res, next) => {
    const email = (req.headers['x-test-user'] as string) || USER_A;
    req.user = { email, sub: `sub-${email}` };
    next();
  });
  app.use(basePath, router);
  const server = http.createServer(app);
  beforeAll(() => listen(server));
  return server;
}
