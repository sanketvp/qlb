import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RedirectingTokenServer {
  /** The token URL, which answers `status` with a Location pointing at a 200 endpoint. */
  url: string;
  /** Every request the server received, as `METHOD path`. */
  requests: string[];
  close(): Promise<void>;
}

/** A loopback token endpoint that redirects; a followed redirect would reach the 200 endpoint. */
export async function redirectingTokenServer(status: 307 | 308): Promise<RedirectingTokenServer> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    request.resume();
    if (request.url === '/v1/oauth/token') {
      response.writeHead(status, { Location: '/elsewhere/token' }).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ access_token: 'access-after', refresh_token: 'refresh-after', expires_in: 3600 }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1/oauth/token`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
