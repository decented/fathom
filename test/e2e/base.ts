import { expect, test as base } from '@playwright/test';

// Every flow runs with a guard on the content security policy (spec 14 §2, M2 final review F5): the browser reports each request or inline script the policy
// blocked as a `securitypolicyviolation` event, and a flow fails if the app ever causes one. The policy is the one `kit.csp` writes into the page, so this is the
// real app under the real policy.
export const test = base.extend<{ cspGuard: void }>({
  cspGuard: [
    async ({ context }, use) => {
      const violations: string[] = [];
      await context.addInitScript(() => {
        document.addEventListener('securitypolicyviolation', (e) => console.error(`CSP-VIOLATION ${e.violatedDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}`));
      });
      context.on('console', (m) => {
        if (m.text().startsWith('CSP-VIOLATION') || /Content Security Policy/i.test(m.text())) violations.push(m.text());
      });
      await use();
      expect(violations, 'the content security policy blocked something').toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
