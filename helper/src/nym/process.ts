import { fork } from 'node:child_process';

import { guardConnections } from './guard.ts';
import type { FromTunnel, ToTunnel } from './messages.ts';
import type { OpenPlace } from './route.ts';
import { ECHO, serveTunnel, type MixnetClient, type TunnelLimits } from './tunnel.ts';

/** Gives each tunnel a process that runs `program`, which calls serveTunnelProcess(). */
export function tunnelProcess(program: URL): OpenPlace {
  return (on) => {
    // The tunnel's process has no use for the helper's key and its token, so it does not get them.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('HELPER_')));
    // Nor does it write to the helper's log: Nym's module says there which connections it opens. Its errors are kept.
    const child = fork(program, {
      env,
      execArgv: [],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    child.on('message', (message) => {
      on.said(message as FromTunnel);
    });
    child.once('error', (error) => {
      on.ended(`its process failed: ${error.message}`);
    });
    child.once('exit', (code, signal) => {
      on.ended(`its process stopped with ${signal ?? `code ${code ?? '?'}`}`);
    });
    return {
      send(message) {
        // A process that is gone takes no message; its end settles the calls.
        child.send(message, () => undefined);
      },
      close() {
        child.kill('SIGKILL');
      },
    };
  };
}

/** The other side: serves one tunnel in this process, which connects to Nym's hosts and to nobody it reaches through Nym. */
export function serveTunnelProcess(nym: MixnetClient, limits?: TunnelLimits): void {
  const tell = (message: FromTunnel): void => {
    process.send?.(message);
  };
  const receive = serveTunnel(nym, tell, limits);
  const routed = new Set<string>();
  guardConnections((host, port) => {
    const refused = routed.has(host);
    tell({ kind: refused ? 'refused' : 'connection', to: port === undefined ? host : `${host}:${port}` });
    return !refused;
  });
  process.on('message', (message: ToTunnel) => {
    const urls = message.kind === 'start' ? [message.nodeUrl, message.relayerUrl, ECHO] : [message.call.url];
    for (const url of urls) if (url !== undefined) routed.add(new URL(url).hostname);
    receive(message);
  });
  // The helper is gone, and with it everyone this tunnel is for.
  process.once('disconnect', () => process.exit());
}
