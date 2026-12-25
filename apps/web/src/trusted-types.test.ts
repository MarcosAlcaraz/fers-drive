import { describe, expect, it } from 'vitest';
import { isAllowedScriptUrl } from './trusted-types';

describe('política Trusted Types', () => {
  const origin = 'https://drive.example.test';
  it.each([
    ['/assets/worker-abc.js', true],
    [`${origin}/assets/worker-abc.js`, true],
    ['/sw.js', true],
    ['https://evil.test/assets/x.js', false],
    ['/assets/x.js?y=1', false],
    ['data:text/javascript,alert(1)', false],
    ['blob:https://drive.example.test/123', false],
    ['/api/me', false],
  ])('%s → %s', (url, ok) => {
    expect(isAllowedScriptUrl(url, origin)).toBe(ok);
  });
});
