import { describe, expect, it } from 'vitest';
import { fathomMessageRegistry, REPO_ROOT } from '../scripts/message-registry.mjs';

// The message registry adds each message a module names to that module (scripts/message-registry.mjs). The bundler names modules with forward slashes on every system,
// and on Windows Node gives the repository with backslashes. When the two were compared as they came, a Windows build registered no messages and its pages had no words.
type Transform = (code: string, id: string) => { code: string } | null;
const transformOf = (root?: string): Transform => {
  const plugin = fathomMessageRegistry({ messages: `${REPO_ROOT}/messages/en-GB.json`, ...(root ? { root } : {}) });
  return (plugin.transform as unknown as Transform).bind(plugin);
};
const SOURCE = "<script lang=\"ts\">\n  const x = t('common.save');\n</script>\n";

describe('the message registry on Windows paths', () => {
  it('registers what a module names when the repository is given with backslashes and the module with forward slashes', () => {
    const out = transformOf('D:\\a\\fathom\\fathom\\')(SOURCE, 'D:/a/fathom/fathom/src/lib/ui/Thing.svelte');
    expect(out?.code).toContain('virtual:fathom-message/common.save');
  });
  it('and when both come with backslashes', () => {
    expect(transformOf('D:\\a\\fathom\\fathom')(SOURCE, 'D:\\a\\fathom\\fathom\\src\\lib\\ui\\Thing.svelte')?.code).toContain('virtual:fathom-message/common.save');
  });
  it('still leaves out modules outside the source, and the dependencies', () => {
    const transform = transformOf('D:\\a\\fathom\\fathom');
    expect(transform(SOURCE, 'D:/a/fathom/fathom/node_modules/x/Thing.svelte')).toBeNull();
    expect(transform(SOURCE, 'D:/elsewhere/src/Thing.svelte')).toBeNull();
  });
  it('works as before on this machine', () => {
    expect(transformOf()(SOURCE, `${REPO_ROOT.replace(/\/$/, '')}/src/lib/ui/Thing.svelte`)?.code).toContain('virtual:fathom-message/common.save');
  });
});
