//! Pure DAG checks for a mission plan. Rejects anything ambiguous instead of guessing: unknown or self dependencies,
//! cycles, duplicate ids, and unordered nodes whose owned paths overlap.
use super::plan::{parse_plan, MissionPlan};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeState {
    Pending,
    Running,
    Done,
    Failed,
    Cancelled,
    Skipped,
}

#[derive(Debug, Clone)]
pub enum PlanCheck {
    Ok { plan: MissionPlan, order: Vec<String>, layers: Vec<Vec<String>> },
    Err(Vec<String>),
}

fn norm(p: &str) -> String {
    let s = p.replace('\\', "/");
    let s = s.strip_prefix("./").unwrap_or(&s);
    s.trim_end_matches('/').to_lowercase()
}

/// Same file, or one is a folder containing the other.
pub fn paths_overlap(a: &str, b: &str) -> bool {
    let (x, y) = (norm(a), norm(b));
    x == y || x.starts_with(&format!("{y}/")) || y.starts_with(&format!("{x}/"))
}

pub fn check_plan(input: &Value) -> PlanCheck {
    match parse_plan(input) {
        Err(e) => PlanCheck::Err(e),
        Ok(plan) => check_parsed(plan),
    }
}

pub fn check_parsed(plan: MissionPlan) -> PlanCheck {
    let mut errors = vec![];
    let mut ids = HashSet::new();
    for n in &plan.nodes {
        if !ids.insert(n.id.clone()) {
            errors.push(format!("Duplicate node id \"{}\".", n.id));
        }
    }
    for n in &plan.nodes {
        for d in &n.depends_on {
            if *d == n.id {
                errors.push(format!("Node \"{}\" depends on itself.", n.id));
            } else if !ids.contains(d) {
                errors.push(format!("Node \"{}\" depends on unknown node \"{d}\".", n.id));
            }
        }
        if n.depends_on.iter().collect::<HashSet<_>>().len() != n.depends_on.len() {
            errors.push(format!("Node \"{}\" lists a dependency twice.", n.id));
        }
    }
    if !errors.is_empty() {
        return PlanCheck::Err(errors);
    }
    // Kahn's algorithm, level by level; whatever is left is on a cycle.
    let mut indeg: HashMap<&str, usize> = plan.nodes.iter().map(|n| (n.id.as_str(), n.depends_on.len())).collect();
    let mut layers: Vec<Vec<String>> = vec![];
    let mut frontier: Vec<String> = plan.nodes.iter().filter(|n| n.depends_on.is_empty()).map(|n| n.id.clone()).collect();
    let mut seen = 0;
    while !frontier.is_empty() {
        seen += frontier.len();
        let mut next = vec![];
        for id in &frontier {
            for n in &plan.nodes {
                if !n.depends_on.contains(id) {
                    continue;
                }
                let left = indeg.get_mut(n.id.as_str()).unwrap();
                *left -= 1;
                if *left == 0 {
                    next.push(n.id.clone());
                }
            }
        }
        layers.push(std::mem::replace(&mut frontier, next));
    }
    if seen != plan.nodes.len() {
        let done: HashSet<&String> = layers.iter().flatten().collect();
        let stuck: Vec<&str> = plan.nodes.iter().filter(|n| !done.contains(&n.id)).map(|n| n.id.as_str()).collect();
        return PlanCheck::Err(vec![format!("The plan has a dependency cycle involving: {}.", stuck.join(", "))]);
    }
    // Ancestors per node, to know which pairs can ever run at the same time.
    let by_id: HashMap<&str, _> = plan.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let mut anc: HashMap<String, HashSet<String>> = HashMap::new();
    for id in layers.iter().flatten() {
        let mut s = HashSet::new();
        for d in &by_id[id.as_str()].depends_on {
            s.insert(d.clone());
            s.extend(anc[d].iter().cloned());
        }
        anc.insert(id.clone(), s);
    }
    for i in 0..plan.nodes.len() {
        for j in i + 1..plan.nodes.len() {
            let (a, b) = (&plan.nodes[i], &plan.nodes[j]);
            if anc[&a.id].contains(&b.id) || anc[&b.id].contains(&a.id) {
                continue; // ordered: never concurrent
            }
            let hit = a.owned_paths.iter().flat_map(|p| b.owned_paths.iter().filter(|q| paths_overlap(p, q)).map(move |q| format!("{p} / {q}"))).next();
            if let Some(h) = hit {
                errors.push(format!("Nodes \"{}\" and \"{}\" could run together but both own {h}. Order them with a dependency or split the paths.", a.id, b.id));
            }
        }
    }
    if !errors.is_empty() {
        return PlanCheck::Err(errors);
    }
    let order = layers.iter().flatten().cloned().collect();
    PlanCheck::Ok { plan, order, layers }
}

fn st(state: &HashMap<String, NodeState>, id: &str) -> Option<NodeState> {
    state.get(id).copied()
}

/// Nodes that may start now: pending, every dependency done, within the free concurrency slots.
pub fn ready_nodes(plan: &MissionPlan, state: &HashMap<String, NodeState>, slots: usize) -> Vec<String> {
    let mut out = vec![];
    for n in &plan.nodes {
        if out.len() >= slots {
            break;
        }
        if st(state, &n.id).unwrap_or(NodeState::Pending) == NodeState::Pending && n.depends_on.iter().all(|d| st(state, d) == Some(NodeState::Done)) {
            out.push(n.id.clone());
        }
    }
    out
}

/// After a failure or cancel, pending nodes that can never run (a dependency did not finish) become skipped.
pub fn skipped_after(plan: &MissionPlan, state: &HashMap<String, NodeState>) -> Vec<String> {
    let mut dead: HashSet<String> = plan.nodes.iter().filter(|n| matches!(st(state, &n.id), Some(NodeState::Failed | NodeState::Cancelled | NodeState::Skipped))).map(|n| n.id.clone()).collect();
    let mut out = vec![];
    let mut grew = true;
    while grew {
        grew = false;
        for n in &plan.nodes {
            if dead.contains(&n.id) || st(state, &n.id).unwrap_or(NodeState::Pending) != NodeState::Pending {
                continue;
            }
            if n.depends_on.iter().any(|d| dead.contains(d)) {
                dead.insert(n.id.clone());
                out.push(n.id.clone());
                grew = true;
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn n(id: &str, extra: Value) -> Value {
        let mut v = json!({ "id": id, "title": id, "prompt": format!("do {id}") });
        if let Value::Object(m) = extra {
            v.as_object_mut().unwrap().extend(m);
        }
        v
    }
    fn plan(nodes: Vec<Value>) -> Value {
        json!({ "title": "t", "nodes": nodes })
    }
    fn msg(v: Value) -> String {
        match check_plan(&v) {
            PlanCheck::Ok { .. } => String::new(),
            PlanCheck::Err(e) => e.join(" "),
        }
    }
    fn ok(v: Value) -> bool {
        matches!(check_plan(&v), PlanCheck::Ok { .. })
    }

    #[test]
    fn accepts_a_diamond_with_layers() {
        let PlanCheck::Ok { layers, plan: p, .. } = check_plan(&plan(vec![
            n("a", json!({})),
            n("b", json!({ "dependsOn": ["a"], "ownedPaths": ["src/b"] })),
            n("c", json!({ "dependsOn": ["a"], "ownedPaths": ["src/c"] })),
            n("d", json!({ "dependsOn": ["b", "c"] })),
        ])) else {
            panic!("plan")
        };
        assert_eq!(layers, vec![vec!["a"], vec!["b", "c"], vec!["d"]]);
        assert_eq!(p.concurrency, 2);
    }

    #[test]
    fn rejects_cycles_self_unknown_duplicates() {
        assert!(msg(plan(vec![n("a", json!({ "dependsOn": ["b"] })), n("b", json!({ "dependsOn": ["a"] }))])).contains("cycle"));
        assert!(msg(plan(vec![n("a", json!({ "dependsOn": ["a"] }))])).contains("itself"));
        assert!(msg(plan(vec![n("a", json!({ "dependsOn": ["zzz"] }))])).contains("unknown"));
        assert!(msg(plan(vec![n("a", json!({})), n("a", json!({}))])).contains("Duplicate"));
    }

    #[test]
    fn overlapping_unordered_paths_and_unsafe_input() {
        assert!(!ok(plan(vec![n("a", json!({ "ownedPaths": ["src"] })), n("b", json!({ "ownedPaths": ["src/x.ts"] }))])));
        assert!(ok(plan(vec![n("a", json!({ "ownedPaths": ["src"] })), n("b", json!({ "dependsOn": ["a"], "ownedPaths": ["src/x.ts"] }))])));
        for p in ["../x", "/etc", "C:/x", "a/../../b"] {
            assert!(!ok(plan(vec![n("a", json!({ "ownedPaths": [p] }))])), "{p}");
        }
        let mut p = plan(vec![n("a", json!({}))]);
        p["concurrency"] = json!(9);
        assert!(!ok(p));
        assert!(!ok(plan(vec![n("a", json!({ "extra": 1 }))])));
    }

    #[test]
    fn overlap_is_segment_aware_and_case_insensitive() {
        assert!(paths_overlap("src/app", "src/app/x.ts"));
        assert!(!paths_overlap("src/app", "src/apple"));
        assert!(paths_overlap("SRC\\a", "src/a"));
    }

    #[test]
    fn ready_and_skipped() {
        let PlanCheck::Ok { plan: p, .. } = check_plan(&plan(vec![n("a", json!({})), n("b", json!({})), n("c", json!({ "dependsOn": ["a"] })), n("d", json!({ "dependsOn": ["c"] }))])) else { panic!() };
        let mut st = HashMap::new();
        assert_eq!(ready_nodes(&p, &st, 1), ["a"]);
        assert_eq!(ready_nodes(&p, &st, 5), ["a", "b"]);
        st.insert("a".to_string(), NodeState::Failed);
        let mut s = skipped_after(&p, &st);
        s.sort();
        assert_eq!(s, ["c", "d"]);
        assert_eq!(ready_nodes(&p, &HashMap::from([("a".to_string(), NodeState::Done)]), 5), ["b", "c"]);
    }
}
