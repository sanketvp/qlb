/** Preload (`--require`) for a CLI child: the process reports Linux, so the stage gate applies. */
Object.defineProperty(process, 'platform', { value: 'linux' });
