import type { WorkerAnswer, WorkerCall, WorkerLeaving, WorkerRefusal } from './zama-worker-messages.ts';

/** The page's end of worker-bridge.ts: does the worker's requests with the page's `fetch`, and hears of its refusals. */
export function serveWorker(port: MessagePort, noteRefused: (to: string) => void): void {
  const underWay = new Map<number, AbortController>();
  port.onmessage = ({ data }) => {
    const message = data as WorkerCall | WorkerLeaving | WorkerRefusal;
    if ('refused' in message) noteRefused(message.refused);
    else if ('left' in message) underWay.get(message.left)?.abort();
    else {
      const call = new AbortController();
      underWay.set(message.id, call);
      void serve(message, call.signal).then((answer) => {
        underWay.delete(message.id);
        port.postMessage(answer, answer.error === undefined ? [answer.body] : []);
      });
    }
  };
}

async function serve(call: WorkerCall, signal: AbortSignal): Promise<WorkerAnswer> {
  const { id, url, method, headers, body } = call;
  try {
    const response = await fetch(url, { method, headers, signal, ...(body && { body }) });
    const { status, statusText } = response;
    return { id, status, statusText, headers: [...response.headers], body: await response.arrayBuffer() };
  } catch (error) {
    return { id, error: error instanceof Error ? error.message : String(error) };
  }
}
