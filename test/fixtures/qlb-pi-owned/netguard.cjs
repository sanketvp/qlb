// Node preload: refuse and record every connection that leaves this machine.
const { appendFileSync } = require('node:fs');
const net = require('node:net');

const connect = net.Socket.prototype.connect;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = first && typeof first === 'object'
    ? first
    : typeof first === 'number'
      ? { port: first, host: typeof args[1] === 'string' ? args[1] : undefined }
      : { path: first };
  const host = options.host ?? 'localhost';
  if (options.path || LOOPBACK.has(host)) return connect.apply(this, args);
  appendFileSync(process.env.NETGUARD_LOG, `${host}:${options.port}\n`);
  process.nextTick(() => this.destroy(Object.assign(new Error(`netguard: blocked ${host}`), { code: 'ECONNREFUSED' })));
  return this;
};
