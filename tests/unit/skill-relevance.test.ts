import { describe, expect, it } from 'vitest';
import { pickSkills } from '../../src/main/skills/installer';

const sk = (name: string, description: string) => ({ name, description });

describe('pickSkills', () => {
  const all = [sk('pdf-tools', 'Fill and merge PDF forms'), sk('react-best-practices', 'React component patterns and performance'), sk('teardown', 'Competitor teardown analysis')];
  it('matches on a name word or two description words', () => {
    expect(pickSkills('please merge these pdf files', all).map((s) => s.name)).toEqual(['pdf-tools']);
    expect(pickSkills('improve react performance', all).map((s) => s.name)).toEqual(['react-best-practices']);
  });
  it('returns nothing for an unrelated prompt', () => {
    expect(pickSkills('rename the variable foo to bar', all)).toEqual([]);
  });
  it('caps the number of skills', () => {
    expect(pickSkills('pdf react teardown', all, 2)).toHaveLength(2);
  });
});
