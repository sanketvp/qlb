#!/usr/bin/env node
function reportError(err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`qlb: ${message}`);
  process.exitCode = 2;
}

function main(): void {
  if (process.argv[2] === 'export') {
    const { runCacheOnlyExport } = require('./export') as typeof import('./export');
    process.exitCode = runCacheOnlyExport(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === 'codex' && process.argv[3] === 'usage-diagnostic') {
    const { runCodexUsageDiagnostic } = require('./codex-usage-diagnostic') as typeof import('./codex-usage-diagnostic');
    process.exitCode = runCodexUsageDiagnostic(process.argv.slice(4));
    return;
  }
  // Before `app` loads: loading it runs adapters and plugins.
  const { stripConfigArgs } = require('./config') as typeof import('./config');
  const { linuxPortGate, linuxPortSite } = require('./linux-stage') as typeof import('./linux-stage');
  const gated = linuxPortGate(stripConfigArgs(process.argv).slice(2), linuxPortSite());
  if (gated !== null) {
    console.error(`qlb ${gated.command}: refused: ${gated.refusal}`);
    process.exitCode = 3;
    return;
  }
  const { main: runApp } = require('./app') as typeof import('./app');
  void runApp().catch(reportError);
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    reportError(err);
  }
}
