// The recording's overlay, drawn into every page before the page's own scripts run: a caption at the bottom, a badge
// while a wait is sped up in the final video, and a pointer that moves to what is clicked, with a ring for the click.
// Styles are set through the CSSOM only, which the pages' content security policies allow (they refuse style
// attributes and <style> elements); a closed shadow root keeps the pages' own CSS out.

/**
 * Runs in the page; Playwright passes its source to addInitScript. Installs `window.__overlay` and draws the state the
 * recorder keeps in `window.__overlayState()`, so a caption survives a navigation.
 */
export function overlayInPage() {
  if (window.__overlay !== undefined) return;
  const FONT = "'Liberation Sans', 'DejaVu Sans', system-ui, sans-serif";
  const SVG = 'http://www.w3.org/2000/svg';
  let parts;

  const styled = (element, properties) => {
    Object.assign(element.style, properties);
    return element;
  };

  function build() {
    if (parts !== undefined && parts.host.isConnected) return parts;
    const root = document.documentElement;
    if (root === null) return undefined;
    const host = styled(document.createElement('div'), {
      position: 'fixed',
      top: '0',
      left: '0',
      width: '100%',
      height: '100%',
      pointerEvents: 'none',
      zIndex: '2147483647',
    });
    const shadow = host.attachShadow({ mode: 'closed' });
    const caption = styled(document.createElement('div'), {
      position: 'absolute',
      left: '50%',
      bottom: '26px',
      transform: 'translateX(-50%)',
      width: 'max-content',
      maxWidth: '1100px',
      boxSizing: 'border-box',
      padding: '14px 26px',
      borderRadius: '12px',
      background: 'rgba(22, 32, 44, 0.93)',
      color: '#ffffff',
      font: `500 23px/1.42 ${FONT}`,
      textAlign: 'center',
      boxShadow: '0 10px 30px rgba(0, 0, 0, 0.28)',
      display: 'none',
    });
    const badge = styled(document.createElement('div'), {
      position: 'absolute',
      top: '16px',
      right: '16px',
      padding: '8px 16px',
      borderRadius: '999px',
      background: '#f0b90b',
      color: '#16202c',
      font: `700 17px/1.2 ${FONT}`,
      boxShadow: '0 6px 18px rgba(0, 0, 0, 0.25)',
      display: 'none',
    });
    const pointer = document.createElementNS(SVG, 'svg');
    pointer.setAttribute('viewBox', '0 0 24 28');
    pointer.setAttribute('width', '26');
    pointer.setAttribute('height', '30');
    const arrow = document.createElementNS(SVG, 'path');
    arrow.setAttribute('d', 'M2 2 L2 23 L7.5 17.5 L11.5 26 L15.2 24.4 L11.3 16 L19 16 Z');
    arrow.setAttribute('fill', '#ffffff');
    arrow.setAttribute('stroke', '#16202c');
    arrow.setAttribute('stroke-width', '1.6');
    arrow.setAttribute('stroke-linejoin', 'round');
    pointer.append(arrow);
    styled(pointer, {
      position: 'absolute',
      left: '0',
      top: '0',
      display: 'none',
      filter: 'drop-shadow(0 2px 3px rgba(0, 0, 0, 0.35))',
    });
    shadow.append(caption, badge, pointer);
    root.append(host);
    parts = { host, shadow, caption, badge, pointer, at: undefined };
    return parts;
  }

  function place(x, y, animate) {
    const p = build();
    if (p === undefined) return;
    const to = `translate(${x}px, ${y}px)`;
    if (animate && p.at !== undefined) {
      p.pointer.animate([{ transform: `translate(${p.at.x}px, ${p.at.y}px)` }, { transform: to }], {
        duration: 450,
        easing: 'ease-in-out',
      });
    }
    p.pointer.style.transform = to;
    p.pointer.style.display = 'block';
    p.at = { x, y };
  }

  /** Draws the recorder's state: { caption, badge, pointer: {x, y} | null }. */
  function show(state) {
    const p = build();
    if (p === undefined || state === null || typeof state !== 'object') return;
    p.caption.textContent = state.caption ?? '';
    p.caption.style.display = state.caption ? 'block' : 'none';
    p.badge.textContent = state.badge ? `${state.badge} · sped up` : '';
    p.badge.style.display = state.badge ? 'block' : 'none';
    if (state.pointer) place(state.pointer.x, state.pointer.y, false);
    else p.pointer.style.display = 'none';
  }

  function pulse(x, y) {
    const p = build();
    if (p === undefined) return;
    const ring = styled(document.createElement('div'), {
      position: 'absolute',
      left: `${x - 24}px`,
      top: `${y - 24}px`,
      width: '48px',
      height: '48px',
      boxSizing: 'border-box',
      borderRadius: '50%',
      border: '4px solid #1f4fd1',
      background: 'rgba(31, 79, 209, 0.18)',
    });
    p.shadow.append(ring);
    const animation = ring.animate(
      [
        { transform: 'scale(0.35)', opacity: 1 },
        { transform: 'scale(1.5)', opacity: 0 },
      ],
      { duration: 650, easing: 'ease-out', fill: 'forwards' },
    );
    animation.finished.then(
      () => ring.remove(),
      () => ring.remove(),
    );
  }

  window.__overlay = { show, move: (x, y) => place(x, y, true), pulse };

  // BTCPay Server in its Development environment, as the demo host runs it, marks <html data-devenv>, and its CSS then
  // draws the screen's breakpoint ("XL") in a corner. The video shows its pages as a production server draws them.
  const plain = () => document.documentElement?.removeAttribute('data-devenv');
  new MutationObserver(plain).observe(document, { childList: true });
  plain();

  // The recorder's binding may arrive a moment after this script runs, and the document element after that.
  let tries = 0;
  const restore = () => {
    if (build() === undefined || typeof window.__overlayState !== 'function') {
      if (++tries < 200) setTimeout(restore, 25);
      return;
    }
    window.__overlayState().then(show, () => undefined);
  };
  restore();
}
