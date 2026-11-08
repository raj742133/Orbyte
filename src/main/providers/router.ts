// Model Router (Phase 3, blueprint §5). Pure: same inputs, same decision. It never invents prices or capabilities:
// `unknown` never satisfies a requirement, and an excluded provider always has a stated reason.
import {
  RouteRequest,
  type CapabilityKey,
  type Provider,
  type RouteDecision,
  type TaskClass,
} from '../../shared/schemas/providers';

const PATTERNS: ReadonlyArray<[Exclude<TaskClass, 'general'>, RegExp]> = [
  ['code-edit', /\b(fix|implement|refactor|rename|add (a |an )?(function|test|feature)|write (a |the )?(function|code|test)|change|edit|patch)\b/i],
  ['review', /\b(review|audit|critique|find (bugs|issues)|code review)\b/i],
  ['explain', /\b(explain|what does|why does|how does|walk me through|summari[sz]e|describe)\b/i],
  ['chat', /^\s*(hi|hello|hey|thanks|thank you)\b/i],
];

/** Conservative: exactly one matching class wins; zero or several matches fall back to `general`. */
export function classifyTask(prompt: string): { taskClass: TaskClass; reason: string } {
  const hits = PATTERNS.filter(([, re]) => re.test(prompt)).map(([c]) => c);
  if (hits.length === 1) return { taskClass: hits[0]!, reason: `Prompt matched only the ${hits[0]} pattern` };
  return {
    taskClass: 'general',
    reason: hits.length === 0 ? 'No task pattern matched' : `Ambiguous: matched ${hits.join(', ')}`,
  };
}

const BILLING_RANK = { free: 0, quota: 1, paid: 2 } as const;
const PRIVACY_RANK = { local: 0, 'hosted-private': 1, 'hosted-public': 2, unknown: 3 } as const;
const CAP_LABEL: Record<CapabilityKey, string> = {
  streaming: 'streaming',
  toolCalling: 'tool calling',
  vision: 'vision',
  cancellation: 'cancellation',
};

function privacyExclusion(p: Provider, ceiling: 'local-only' | 'no-public' | 'any'): string | null {
  if (ceiling === 'any') return null;
  if (ceiling === 'local-only') return p.privacy === 'local' ? null : `Privacy is ${p.privacy}; only local providers are allowed`;
  if (p.privacy === 'hosted-public') return 'Privacy is hosted-public; the ceiling forbids public hosts';
  if (p.privacy === 'unknown') return 'Privacy is unknown, so it cannot be shown to stay inside the ceiling';
  return null;
}

function billingExclusion(p: Provider, ceiling: 'free' | 'quota' | 'paid'): string | null {
  if (p.billing === 'unknown') return 'Billing is unknown, so it cannot be shown to stay inside the budget';
  return BILLING_RANK[p.billing] > BILLING_RANK[ceiling] ? `Billing is ${p.billing}; the budget allows up to ${ceiling}` : null;
}

export function routeTask(rawRequest: RouteRequest, providers: readonly Provider[]): RouteDecision {
  const req = RouteRequest.parse(rawRequest);
  const cls = req.taskClass ? { taskClass: req.taskClass, reason: 'Set manually' } : classifyTask(req.prompt);

  const excluded: RouteDecision['excluded'] = [];
  const warnings: string[] = [];
  const eligible: Provider[] = [];
  for (const p of providers) {
    const why =
      (!p.enabled ? 'Provider is disabled' : null) ??
      privacyExclusion(p, req.privacyCeiling) ??
      billingExclusion(p, req.billingCeiling);
    if (why) {
      excluded.push({ providerId: p.id, label: p.label, reason: why });
      continue;
    }
    const capWhy = req.require
      .map((k) => (p.capabilities[k].state === 'supported' ? null : `${CAP_LABEL[k]} is ${p.capabilities[k].state}`))
      .find((r) => r !== null);
    const latWhy =
      req.maxLatencyMs === undefined
        ? null
        : p.latencyMs === 'unknown'
          ? 'Latency is unknown'
          : p.latencyMs > req.maxLatencyMs
            ? `Latency ${p.latencyMs} ms exceeds ${req.maxLatencyMs} ms`
            : null;
    // A manual override skips capability/latency filters (the user decided) but gets a warning below.
    if ((capWhy || latWhy) && !req.providerId) {
      excluded.push({ providerId: p.id, label: p.label, reason: (capWhy ?? latWhy)! });
      continue;
    }
    eligible.push(p);
  }

  eligible.sort(
    (a, b) =>
      BILLING_RANK[a.billing as 'free'] - BILLING_RANK[b.billing as 'free'] ||
      PRIVACY_RANK[a.privacy] - PRIVACY_RANK[b.privacy] ||
      a.createdAt - b.createdAt ||
      a.id.localeCompare(b.id),
  );

  const base = {
    taskClass: cls.taskClass,
    classifiedBy: req.taskClass ? ('manual' as const) : ('auto' as const),
    classificationReason: cls.reason,
    routedBy: 'orbyte' as const,
  };

  if (req.providerId) {
    const chosen = eligible.find((p) => p.id === req.providerId);
    if (!chosen) {
      const ex = excluded.find((e) => e.providerId === req.providerId);
      return {
        ...base,
        selectedProviderId: null,
        selectedLabel: null,
        isManualOverride: true,
        reason: ex ? `Manual choice refused: ${ex.reason}` : 'Manual choice refused: provider not found',
        fallbacks: [],
        excluded,
        warnings,
      };
    }
    for (const k of req.require) {
      if (chosen.capabilities[k].state !== 'supported') warnings.push(`${CAP_LABEL[k]} is ${chosen.capabilities[k].state} for the chosen provider`);
    }
    if (chosen.quotaNotice) warnings.push(chosen.quotaNotice);
    return {
      ...base,
      selectedProviderId: chosen.id,
      selectedLabel: chosen.label,
      isManualOverride: true,
      reason: 'Chosen manually; privacy and budget limits still applied',
      fallbacks: [],
      excluded,
      warnings,
    };
  }

  const [first, ...rest] = eligible;
  if (!first) {
    return {
      ...base,
      selectedProviderId: null,
      selectedLabel: null,
      isManualOverride: false,
      reason: providers.length === 0 ? 'No providers are configured' : 'No provider satisfies the privacy, budget, latency and capability limits',
      fallbacks: [],
      excluded,
      warnings,
    };
  }
  if (first.quotaNotice) warnings.push(first.quotaNotice);
  return {
    ...base,
    selectedProviderId: first.id,
    selectedLabel: first.label,
    isManualOverride: false,
    reason: `Eligible; ranked first by billing (${first.billing}) then privacy (${first.privacy}) then age`,
    fallbacks: rest.map((p) => p.id),
    excluded,
    warnings,
  };
}
