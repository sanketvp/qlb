/** Preload (`--require`) for a CLI child: the process reports macOS, so the stage gate never applies. */
Object.defineProperty(process, 'platform', { value: 'darwin' });
