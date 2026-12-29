/** Tells of each connection that the policy of a page, a frame or a worker refuses; `scope` is its document or `self`. */
export function watchRefusals(scope: EventTarget, tell: (to: string) => void): void {
  scope.addEventListener('securitypolicyviolation', (event) => {
    const { blockedURI } = event as SecurityPolicyViolationEvent;
    // A policy refuses other things as well, an inline style of a browser extension say.
    if (/^(https?|wss?):/.test(blockedURI)) tell(blockedURI);
  });
}
