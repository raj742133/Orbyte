// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { addPlanStep, planProblem, planSteps, possibleParents, removePlanStep, updatePlanStep } from '../../../src/renderer/src/mission-routing';
import { PlanSteps } from '../../../src/renderer/src/PlanSteps';

afterEach(cleanup);

const node = (id: string, dependsOn: string[] = []) => ({ id, title: id.toUpperCase(), prompt: `do ${id}`, dependsOn });
const PLAN = JSON.stringify({ title: 'Demo', review: { by: 'claude-code' }, nodes: [{ ...node('a'), agent: { kind: 'claude-code' } }, node('b', ['a']), node('c', ['b'])] });

describe('plan edits', () => {
  it('keeps fields the form does not show', () => {
    const next = JSON.parse(updatePlanStep(PLAN, 'a', { title: 'New' })!);
    expect(next.review).toEqual({ by: 'claude-code' });
    expect(next.nodes[0]).toMatchObject({ title: 'New', agent: { kind: 'claude-code' } });
  });
  it('adds a step after the last one with an unused id', () => {
    const clash = JSON.stringify({ title: 't', nodes: [node('step-2')] });
    expect(planSteps(addPlanStep(clash)!)!.steps[1]).toMatchObject({ id: 'step-3', dependsOn: ['step-2'] });
  });
  it('hands a removed step its place in the order to the steps after it', () => {
    expect(planSteps(removePlanStep(PLAN, 'b')!)!.steps.map((s) => [s.id, s.dependsOn])).toEqual([['a', []], ['c', ['a']]]);
  });
  it('never offers a dependency that would make a circle', () => {
    const { steps } = planSteps(PLAN)!;
    expect(possibleParents(steps, 'a')).toEqual([]);
    expect(possibleParents(steps, 'c').map((s) => s.id)).toEqual(['a', 'b']);
  });
  it('gives no form for text it cannot represent', () => {
    for (const bad of ['{ nope', '{}', JSON.stringify({ nodes: [null] }), JSON.stringify({ nodes: [node('a'), node('a')] })]) expect(planSteps(bad)).toBeNull();
  });
  it('says what is missing in plain words', () => {
    expect(planProblem(PLAN)).toBeNull();
    expect(planProblem(addPlanStep(PLAN)!)).toBe('Step 4 needs a name.');
    expect(planProblem(updatePlanStep(PLAN, 'b', { prompt: ' ' })!)).toBe('Step 2 (B) needs instructions.');
  });
});

function Host() {
  const [text, setText] = useState(PLAN);
  return (
    <>
      <PlanSteps text={text} onEdit={(n) => n !== null && setText(n)} />
      <output>{text}</output>
    </>
  );
}
const saved = () => planSteps(document.querySelector('output')!.textContent!)!;

describe('PlanSteps', () => {
  it('edits names, files, order and steps', () => {
    render(<Host />);
    fireEvent.change(screen.getByLabelText('Mission name'), { target: { value: 'Ship it' } });
    fireEvent.change(screen.getAllByLabelText('Files it may change')[0]!, { target: { value: 'src/a, ' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'A' })[0]!);
    expect(saved()).toMatchObject({ title: 'Ship it', steps: [{ ownedPaths: ['src/a'] }, { dependsOn: [] }, {}] });
    expect((screen.getAllByLabelText('Files it may change')[0] as HTMLInputElement).value).toBe('src/a, ');
    fireEvent.click(screen.getByRole('button', { name: 'Add step' }));
    expect(saved().steps).toHaveLength(4);
    fireEvent.click(screen.getByRole('button', { name: 'Remove step 4' }));
    expect(saved().steps).toHaveLength(3);
  });
});
