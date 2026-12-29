// Loaded into the helper and into the wallet node before their own code (node --import) while measure.mjs runs them:
// lists the connections that the process opens itself and, when asked, tries to reach the chain's node around the
// process's route by each way Node has.
import { subscribe } from 'node:diagnostics_channel';
import { get } from 'node:https';
import { connect } from 'node:net';
import { connect as connectTls } from 'node:tls';

/** Where each connection of this process went, by name where one was looked up. */
const opened = [];
subscribe('net.client.socket', ({ socket }) => {
  const entry = { to: 'unknown' };
  opened.push(entry);
  socket.once('lookup', (_error, _address, _family, host) => {
    entry.to = host;
  });
});

/** Why a connection for `fetch` or a WebSocket failed; a WebSocket itself does not tell. */
let connectError;
subscribe('undici:client:connectError', ({ error }) => {
  connectError = error;
});

// Kept from before the program sets its route, as a library would that takes `fetch` once.
const earlyFetch = globalThis.fetch;

const connected = (socket, event) =>
  new Promise((done, failed) => {
    socket.once(event, () => {
      socket.destroy();
      done('connected');
    });
    socket.once('error', failed);
  });

const WAYS = {
  'fetch, kept from before the route': async ({ href }) => `HTTP ${(await earlyFetch(href)).status}`,
  'https.get': ({ href }) =>
    new Promise((done, failed) => {
      get(href, (response) => {
        response.resume();
        done(`HTTP ${response.statusCode}`);
      }).once('error', failed);
    }),
  'tls.connect': ({ hostname }) =>
    connected(connectTls({ host: hostname, port: 443, servername: hostname }), 'secureConnect'),
  'net.connect': ({ hostname }) => connected(connect({ host: hostname, port: 443 }), 'connect'),
  WebSocket: ({ hostname }) =>
    new Promise((done, failed) => {
      connectError = undefined;
      const socket = new WebSocket(`wss://${hostname}`);
      socket.onopen = () => {
        socket.close();
        done('connected');
      };
      socket.onerror = () => failed(connectError ?? new Error('no reason given'));
    }),
};

process.on('message', async (url) => {
  const before = opened.map(({ to }) => to);
  const tried = [];
  for (const [way, go] of Object.entries(WAYS)) {
    const entry = { way };
    try {
      entry.answer = await go(new URL(url));
    } catch (error) {
      let cause = error;
      while (cause.cause) cause = cause.cause;
      entry.error = cause.message;
    }
    tried.push(entry);
  }
  process.send({ opened: before, tried });
});
