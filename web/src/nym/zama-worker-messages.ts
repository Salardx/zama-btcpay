/** Comes with the port on which the worker and the page talk. */
export const HELLO = 'nym-bridge';

export interface WorkerCall {
  readonly id: number;
  readonly url: string;
  readonly method: string;
  readonly headers: [string, string][];
  readonly body: ArrayBuffer | undefined;
}

/** A connection that the page's policy refused in the worker. */
export interface WorkerRefusal {
  readonly refused: string;
}

export type WorkerAnswer =
  | {
      readonly id: number;
      readonly status: number;
      readonly statusText: string;
      readonly headers: [string, string][];
      readonly body: ArrayBuffer;
      readonly error?: undefined;
    }
  | { readonly id: number; readonly error: string };
