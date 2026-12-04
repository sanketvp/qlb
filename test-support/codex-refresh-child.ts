import './runtime-guard';

import { consumeCodexSlot, sendCodexRefresh } from '../src/codex-consume';
import { CodexSlots } from '../src/codex-slots';
import { FileKeychain } from './file-keychain';

const [dbPath, keychainPath, stashDir, url, accountId] = process.argv.slice(2) as [string, string, string, string, string];
const slots = new CodexSlots({ keychain: new FileKeychain(keychainPath), stashDir });
void consumeCodexSlot({
  accountId, snapshot: slots.readSlot(accountId, { fresh: true }).document, trigger: 'force', force: true,
  slots, store: { dbPath }, holders: async () => [],
  transport: (request) => sendCodexRefresh({ ...request, url }),
});
