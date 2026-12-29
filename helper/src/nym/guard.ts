import { Socket } from 'node:net';

/**
 * Asks `allows` about every TCP connection this process is about to open, before the name is even looked up, and
 * refuses the ones it says no to. `fetch`, WebSocket, TLS and whatever a library brings all connect through
 * `Socket.prototype.connect`. Returns a function that lifts the guard.
 */
export function guardConnections(allows: (host: string, port: number | undefined) => boolean): () => void {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called below on the socket it was meant for
  const connect = Socket.prototype.connect as (this: Socket, ...args: unknown[]) => Socket;
  function guarded(this: Socket, ...args: unknown[]): Socket {
    const { host, port } = targetOf(args);
    if (allows(host, port)) return connect.apply(this, args);
    // As a connection that failed, once the caller has set the socket up and listens.
    process.nextTick(() => {
      this.destroy(new Error(`Refused a direct connection to ${host}: this process goes through Nym or nowhere.`));
    });
    return this;
  }
  Socket.prototype.connect = guarded;
  return () => {
    Socket.prototype.connect = connect;
  };
}

/** Where a call of `connect` wants to go, in each of the forms Node takes it. */
function targetOf(args: readonly unknown[]): { host: string; port: number | undefined } {
  // net.connect() hands its own arguments over as one array: the options, then the callback.
  const [first, second] = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
  if (typeof first === 'object' && first !== null) {
    const { host, port, path } = first as { host?: string; port?: number | string; path?: string };
    return { host: path ?? host ?? 'localhost', port: port === undefined ? undefined : Number(port) };
  }
  return { host: typeof second === 'string' ? second : 'localhost', port: Number(first) };
}
