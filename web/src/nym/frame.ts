import type { FromTunnel } from '../../../helper/src/nym/messages.ts';
import type { OpenPlace } from '../../../helper/src/nym/route.ts';

/** Gives each tunnel a hidden frame with nym-tunnel.html, whose policy lets it connect to Nym and to nobody else. */
export const tunnelFrame: OpenPlace = (on) => {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = ({ data }) => {
    on.said(data as FromTunnel);
  };
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.src = './nym-tunnel.html';
  // The frame's script has run by then, and listens.
  frame.addEventListener('load', () => {
    frame.contentWindow?.postMessage('tunnel', location.origin, [port2]);
  });
  document.body.append(frame);
  return {
    send(message) {
      port1.postMessage(message);
    },
    close() {
      port1.close();
      // The frame's worker, its connections and its memory go with it.
      frame.remove();
      queueMicrotask(() => {
        on.ended('its frame was closed');
      });
    },
  };
};
