import { describe, expect, it } from 'vitest';
import { BUILT_IN, fillTemplate } from '../../../src/renderer/src/mission-templates';
import { MissionPlan } from '../../../src/shared/schemas/mission';

describe('mission templates', () => {
  it('every built-in template fills to a valid mission plan', () => {
    for (const t of BUILT_IN) {
      const text = fillTemplate(t.plan, t.params);
      expect(text).not.toMatch(/\{\{/);
      expect(MissionPlan.safeParse(JSON.parse(text)).success, t.id).toBe(true);
    }
  });
  it('escapes values so a quote cannot break the JSON', () => {
    const t = BUILT_IN.find((x) => x.id === 'upgrade-dep')!;
    const text = fillTemplate(t.plan, [{ key: 'package', label: '', value: 'a"b' }]);
    expect(JSON.parse(text).title).toBe('Upgrade a"b');
  });
});
