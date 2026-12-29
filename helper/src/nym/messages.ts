/** One HTTP request on its way through the tunnel. */
export interface Call {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array<ArrayBuffer> | undefined;
}

/** What a tunnel's place is told. */
export type ToTunnel =
  | {
      readonly kind: 'start';
      /** The chain's node, as a request names it: the first question through the tunnel goes there. */
      readonly nodeUrl: string;
      /** Zama's relayer, for a tunnel that will be asked for it. */
      readonly relayerUrl?: string | undefined;
      /** How many bytes a connection may have under way; Nym's own choice when absent. */
      readonly tcpBufferSize?: number | undefined;
    }
  | { readonly kind: 'call'; readonly id: number; readonly call: Call };

/** What a tunnel's place tells. */
export type FromTunnel =
  /** The tunnel stands and the chain's node answered through it. */
  | { readonly kind: 'ready' }
  /** The address that an echo service saw: Nym's exit. */
  | { readonly kind: 'exit'; readonly address: string }
  | {
      readonly kind: 'answer';
      readonly id: number;
      readonly status: number;
      readonly statusText: string;
      readonly headers: readonly [string, string][];
      readonly body: Uint8Array<ArrayBuffer>;
    }
  /** No answer came back for this call. */
  | { readonly kind: 'failure'; readonly id: number; readonly reason: string }
  /** The place opened a connection: to Nym's own directory and gateway, never to a host it reaches through Nym. */
  | { readonly kind: 'connection'; readonly to: string }
  | { readonly kind: 'refused'; readonly to: string }
  /** The tunnel is of no use, for this reason: its place can be closed. */
  | { readonly kind: 'leaving'; readonly reason: string };
