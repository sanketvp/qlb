export interface CredentialedRequest {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  redirects?: 'same-origin' | 'refuse';
}

export interface RedirectableResponse {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  body?: { cancel(): Promise<void> } | null;
}

export type ManualRedirectFetch<R extends RedirectableResponse> = (input: string, init: {
  method: string;
  headers: Record<string, string>;
  body?: string;
  redirect: 'manual';
  signal: AbortSignal;
}) => Promise<R>;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 20;

export async function fetchWithinOrigin<R extends RedirectableResponse>(fetchFn: ManualRedirectFetch<R>, request: CredentialedRequest): Promise<R> {
  const origin = new URL(request.url).origin;
  let url = request.url;
  for (let hops = 0; ; hops += 1) {
    const response = await fetchFn(url, {
      method: request.method,
      headers: request.headers,
      ...(request.body === undefined ? {} : { body: request.body }),
      redirect: 'manual',
      signal: request.signal,
    });
    const location = response.headers.get('Location');
    if (request.redirects === 'refuse' || request.method === 'POST' || !REDIRECT_STATUSES.has(response.status) || location === null || hops === MAX_REDIRECT_HOPS) return response;
    const next = URL.canParse(location, url) ? new URL(location, url) : null;
    if (next?.origin !== origin || next.username !== '' || next.password !== '') return response;
    await response.body?.cancel();
    url = next.href;
  }
}
