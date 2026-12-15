//! Model Router (Phase 3). Pure: same inputs, same decision. `unknown` never satisfies a requirement, and an
//! excluded provider always has a stated reason.
use super::schema::*;
use once_cell::sync::Lazy;
use regex::Regex;

static PATTERNS: Lazy<Vec<(TaskClass, Regex)>> = Lazy::new(|| {
    vec![
        (TaskClass::CodeEdit, Regex::new(r"(?i)\b(fix|implement|refactor|rename|add (a |an )?(function|test|feature)|write (a |the )?(function|code|test)|change|edit|patch)\b").unwrap()),
        (TaskClass::Review, Regex::new(r"(?i)\b(review|audit|critique|find (bugs|issues)|code review)\b").unwrap()),
        (TaskClass::Explain, Regex::new(r"(?i)\b(explain|what does|why does|how does|walk me through|summari[sz]e|describe)\b").unwrap()),
        (TaskClass::Chat, Regex::new(r"(?i)^\s*(hi|hello|hey|thanks|thank you)\b").unwrap()),
    ]
});

/// Conservative: exactly one matching class wins; zero or several matches fall back to `general`.
pub fn classify_task(prompt: &str) -> (TaskClass, String) {
    let hits: Vec<TaskClass> = PATTERNS.iter().filter(|(_, re)| re.is_match(prompt)).map(|(c, _)| *c).collect();
    if hits.len() == 1 {
        return (hits[0], format!("Prompt matched only the {} pattern", hits[0].as_str()));
    }
    let reason = if hits.is_empty() { "No task pattern matched".to_string() } else { format!("Ambiguous: matched {}", hits.iter().map(|c| c.as_str()).collect::<Vec<_>>().join(", ")) };
    (TaskClass::General, reason)
}

fn privacy_exclusion(p: &Provider, ceiling: PrivacyCeiling) -> Option<String> {
    match ceiling {
        PrivacyCeiling::Any => None,
        PrivacyCeiling::LocalOnly => (p.privacy != Privacy::Local).then(|| format!("Privacy is {}; only local providers are allowed", p.privacy.as_str())),
        PrivacyCeiling::NoPublic => match p.privacy {
            Privacy::HostedPublic => Some("Privacy is hosted-public; the ceiling forbids public hosts".into()),
            Privacy::Unknown => Some("Privacy is unknown, so it cannot be shown to stay inside the ceiling".into()),
            _ => None,
        },
    }
}

fn billing_exclusion(p: &Provider, ceiling: BillingCeiling) -> Option<String> {
    match p.billing.rank() {
        None => Some("Billing is unknown, so it cannot be shown to stay inside the budget".into()),
        Some(r) if r > ceiling.rank() => Some(format!("Billing is {}; the budget allows up to {}", p.billing.as_str(), ceiling.as_str())),
        _ => None,
    }
}

pub fn route_task(req: &RouteRequest, providers: &[Provider]) -> RouteDecision {
    let (task_class, class_reason) = match req.task_class {
        Some(c) => (c, "Set manually".to_string()),
        None => classify_task(&req.prompt),
    };
    let mut excluded = vec![];
    let mut warnings = vec![];
    let mut eligible: Vec<&Provider> = vec![];
    for p in providers {
        let why = (!p.enabled).then(|| "Provider is disabled".to_string()).or_else(|| privacy_exclusion(p, req.privacy_ceiling)).or_else(|| billing_exclusion(p, req.billing_ceiling));
        if let Some(why) = why {
            excluded.push(Excluded { provider_id: p.id.clone(), label: p.label.clone(), reason: why });
            continue;
        }
        let cap_why = req.require.iter().find_map(|k| {
            let st = p.capabilities.get(k.as_str()).state;
            (st != CapState::Supported).then(|| format!("{} is {}", capability_label(k.as_str()), st.as_str()))
        });
        let lat_why = match (req.max_latency_ms, p.latency_ms) {
            (None, _) => None,
            (Some(_), Latency::Unknown(_)) => Some("Latency is unknown".to_string()),
            (Some(max), Latency::Ms(ms)) if ms > max => Some(format!("Latency {ms} ms exceeds {max} ms")),
            _ => None,
        };
        // A manual override skips capability/latency filters (the user decided) but gets a warning below.
        if (cap_why.is_some() || lat_why.is_some()) && req.provider_id.is_none() {
            excluded.push(Excluded { provider_id: p.id.clone(), label: p.label.clone(), reason: cap_why.or(lat_why).unwrap_or_default() });
            continue;
        }
        eligible.push(p);
    }
    eligible.sort_by(|a, b| {
        a.billing.rank().unwrap_or(0).cmp(&b.billing.rank().unwrap_or(0)).then(a.privacy.rank().cmp(&b.privacy.rank())).then(a.created_at.cmp(&b.created_at)).then(a.id.cmp(&b.id))
    });
    let classified_by = if req.task_class.is_some() { "manual" } else { "auto" };
    let decision = |sel: Option<&Provider>, manual: bool, reason: String, fallbacks: Vec<String>, excluded: Vec<Excluded>, warnings: Vec<String>| RouteDecision {
        task_class,
        classified_by,
        classification_reason: class_reason.clone(),
        selected_provider_id: sel.map(|p| p.id.clone()),
        selected_label: sel.map(|p| p.label.clone()),
        is_manual_override: manual,
        reason,
        fallbacks,
        excluded,
        warnings,
        routed_by: "orbyte",
    };

    if let Some(pid) = &req.provider_id {
        let Some(chosen) = eligible.iter().find(|p| &p.id == pid).copied() else {
            let reason = match excluded.iter().find(|e| &e.provider_id == pid) {
                Some(ex) => format!("Manual choice refused: {}", ex.reason),
                None => "Manual choice refused: provider not found".to_string(),
            };
            return decision(None, true, reason, vec![], excluded, warnings);
        };
        for k in &req.require {
            let st = chosen.capabilities.get(k.as_str()).state;
            if st != CapState::Supported {
                warnings.push(format!("{} is {} for the chosen provider", capability_label(k.as_str()), st.as_str()));
            }
        }
        if let Some(n) = &chosen.quota_notice {
            warnings.push(n.clone());
        }
        return decision(Some(chosen), true, "Chosen manually; privacy and budget limits still applied".into(), vec![], excluded, warnings);
    }

    let Some(first) = eligible.first().copied() else {
        let reason = if providers.is_empty() { "No providers are configured" } else { "No provider satisfies the privacy, budget, latency and capability limits" };
        return decision(None, false, reason.into(), vec![], excluded, warnings);
    };
    if let Some(n) = &first.quota_notice {
        warnings.push(n.clone());
    }
    let fallbacks = eligible[1..].iter().map(|p| p.id.clone()).collect();
    let reason = format!("Eligible; ranked first by billing ({}) then privacy ({}) then age", first.billing.as_str(), first.privacy.as_str());
    decision(Some(first), false, reason, fallbacks, excluded, warnings)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(id: &str, billing: Billing, privacy: Privacy, created: i64) -> Provider {
        Provider {
            id: id.into(),
            label: id.into(),
            kind: ProviderKind::GradioSpace,
            target: "o/s".into(),
            secret_ref_id: None,
            billing,
            privacy,
            latency_ms: Latency::default(),
            enabled: true,
            capabilities: Capabilities::unknown(),
            quota_notice: None,
            created_at: created,
        }
    }
    fn req(prompt: &str) -> RouteRequest {
        RouteRequest { prompt: prompt.into(), ..Default::default() }
    }

    #[test]
    fn classifies_conservatively() {
        assert_eq!(classify_task("please fix the login bug").0, TaskClass::CodeEdit);
        assert_eq!(classify_task("explain this module").0, TaskClass::Explain);
        assert_eq!(classify_task("hi there").0, TaskClass::Chat);
        let (c, r) = classify_task("review and fix this");
        assert_eq!(c, TaskClass::General);
        assert!(r.starts_with("Ambiguous"));
        assert_eq!(classify_task("zzz").1, "No task pattern matched");
    }

    #[test]
    fn ranks_and_excludes_with_reasons() {
        let ps = vec![p("b", Billing::Quota, Privacy::HostedPrivate, 1), p("a", Billing::Free, Privacy::HostedPrivate, 2), p("c", Billing::Free, Privacy::HostedPublic, 0), p("d", Billing::Unknown, Privacy::Local, 0)];
        let mut r = req("hello");
        r.billing_ceiling = BillingCeiling::Quota;
        let d = route_task(&r, &ps);
        assert_eq!(d.selected_provider_id.as_deref(), Some("a"));
        assert_eq!(d.fallbacks, vec!["b".to_string()]);
        assert_eq!(d.excluded.len(), 2);
        assert!(d.excluded.iter().any(|e| e.provider_id == "c" && e.reason.contains("hosted-public")));
        assert!(d.excluded.iter().any(|e| e.provider_id == "d" && e.reason.contains("Billing is unknown")));
    }

    #[test]
    fn unknown_capabilities_never_satisfy_and_manual_override_warns() {
        let ps = vec![p("a", Billing::Free, Privacy::Local, 0)];
        let mut r = req("x");
        r.require = vec![CapabilityKey::Streaming];
        let d = route_task(&r, &ps);
        assert!(d.selected_provider_id.is_none());
        assert_eq!(d.excluded[0].reason, "streaming is unknown");
        r.provider_id = Some("a".into());
        let d = route_task(&r, &ps);
        assert_eq!(d.selected_provider_id.as_deref(), Some("a"));
        assert!(d.is_manual_override);
        assert_eq!(d.warnings, vec!["streaming is unknown for the chosen provider".to_string()]);
        r.provider_id = Some("zzz".into());
        assert_eq!(route_task(&r, &ps).reason, "Manual choice refused: provider not found");
        assert_eq!(route_task(&req("x"), &[]).reason, "No providers are configured");
    }

    #[test]
    fn latency_limits() {
        let mut a = p("a", Billing::Free, Privacy::Local, 0);
        a.latency_ms = Latency::Ms(500);
        let b = p("b", Billing::Free, Privacy::Local, 1);
        let mut r = req("x");
        r.max_latency_ms = Some(100);
        let d = route_task(&r, &[a, b]);
        assert!(d.excluded.iter().any(|e| e.reason == "Latency 500 ms exceeds 100 ms"));
        assert!(d.excluded.iter().any(|e| e.reason == "Latency is unknown"));
        let v = serde_json::to_value(&d).unwrap();
        assert_eq!(v["routedBy"], "orbyte");
        assert_eq!(v["classifiedBy"], "auto");
    }
}
