// A mission plan as a form: a name, then one card per step. Edits go straight back into the plan's JSON text.
import { useState } from 'react';
import { MISSION_MAX_NODES } from '../../shared/schemas/mission';
import { Icon } from './icons';
import { addPlanStep, planSteps, possibleParents, removePlanStep, setPlanTitle, updatePlanStep, type PlanStep } from './mission-routing';

/** Free text while typing; the plan gets a clean list. */
function PathsField({ step, onChange }: { step: PlanStep; onChange: (paths: string[]) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      type="text"
      placeholder="Any file. For example: src/api, README.md"
      value={draft ?? step.ownedPaths.join(', ')}
      onChange={(e) => {
        setDraft(e.target.value);
        onChange(e.target.value.split(',').map((p) => p.trim()).filter(Boolean));
      }}
      onBlur={() => setDraft(null)}
    />
  );
}

export function PlanSteps({ text, onEdit }: { text: string; onEdit: (next: string | null) => void }) {
  const plan = planSteps(text);
  if (!plan) return <p className="small" role="status">This plan cannot be shown as steps. Fix the JSON below.</p>;
  const { title, steps } = plan;
  return (
    <div className="plan-steps">
      <label className="plan-field">
        <span>Mission name</span>
        <input type="text" maxLength={120} value={title} onChange={(e) => onEdit(setPlanTitle(text, e.target.value))} />
      </label>
      <ol>
        {steps.map((s, i) => {
          const parents = possibleParents(steps, s.id);
          return (
            <li key={s.id} className="plan-step">
              <div className="plan-step-head">
                <span className="plan-step-n" aria-hidden="true">{i + 1}</span>
                <input type="text" maxLength={120} aria-label={`Step ${i + 1} name`} placeholder="Name this step" value={s.title} onChange={(e) => onEdit(updatePlanStep(text, s.id, { title: e.target.value }))} />
                {steps.length > 1 && (
                  <button type="button" className="icon-btn ghost" aria-label={`Remove step ${i + 1}`} title="Remove step" onClick={() => onEdit(removePlanStep(text, s.id))}>
                    <Icon name="x" />
                  </button>
                )}
              </div>
              <textarea rows={3} maxLength={8000} aria-label={`Step ${i + 1} instructions`} placeholder="What should the agent do?" value={s.prompt} onChange={(e) => onEdit(updatePlanStep(text, s.id, { prompt: e.target.value }))} />
              <label className="plan-field">
                <span>Files it may change</span>
                <PathsField step={s} onChange={(ownedPaths) => onEdit(updatePlanStep(text, s.id, { ownedPaths }))} />
              </label>
              {(parents.length > 0 || s.dependsOn.length > 0) && (
                <div className="plan-after" role="group" aria-label={`Step ${i + 1} starts after`}>
                  <span>Starts after</span>
                  {parents.map((p) => {
                    const on = s.dependsOn.includes(p.id);
                    return (
                      <button key={p.id} type="button" className="plan-chip" aria-pressed={on} onClick={() => onEdit(updatePlanStep(text, s.id, { dependsOn: on ? s.dependsOn.filter((d) => d !== p.id) : [...s.dependsOn, p.id] }))}>
                        {p.title || `Step ${steps.indexOf(p) + 1}`}
                      </button>
                    );
                  })}
                </div>
              )}
            </li>
          );
        })}
      </ol>
      {steps.length < MISSION_MAX_NODES && (
        <button type="button" className="plan-add" onClick={() => onEdit(addPlanStep(text))}>
          <Icon name="plus" /> Add step
        </button>
      )}
    </div>
  );
}
