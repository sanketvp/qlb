import type { CodexAuthDocument } from '../../src/codex-auth';

function unsignedJwt(payload: Record<string, unknown>): string {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
}

export function codexDocument(user: string, refresh: string): CodexAuthDocument {
  return {
    tokens: {
      id_token: unsignedJwt({ 'https://api.openai.com/auth': { chatgpt_user_id: user, chatgpt_account_id: 'account' } }),
      access_token: unsignedJwt({ exp: 1_700_100_000 }),
      refresh_token: refresh,
      account_id: 'account',
    },
    last_refresh: '2023-10-01T00:00:00.000Z',
  };
}
