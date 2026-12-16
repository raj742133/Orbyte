//! The `window.orbyte` bridge injected into the main webview (port of `src/preload/index.ts`), generated from the
//! channel contract. One frozen namespace object per channel namespace; each method invokes the Tauri command `ipc`
//! with `{ channel, arg }` and resolves to the router's envelope. `events.on(name, cb)` accepts only the allowlisted
//! events, throws `TypeError('Unknown event')` otherwise, and returns an unsubscribe function. The whole object is
//! frozen and non-writable. Tauri's internals are captured once, before any page script runs.
use serde_json::Value;

pub struct Contract {
    pub channels: Vec<String>,
    pub events: Vec<String>,
}

pub fn contract() -> Contract {
    let v: Value = serde_json::from_str(orbyte_core::CONTRACT_JSON).expect("channels.json");
    let list = |k: &str, f: &dyn Fn(&Value) -> Option<String>| v[k].as_array().map(|a| a.iter().filter_map(f).collect()).unwrap_or_default();
    Contract {
        channels: list("channels", &|c| c["name"].as_str().map(str::to_string)),
        events: list("events", &|e| e.as_str().map(str::to_string)),
    }
}

pub fn init_script(c: &Contract) -> String {
    script(c, false)
}

/// Debug-build E2E variant: lets the test harness stand in for chosen channels (like Electron specs replacing an
/// `ipcMain` handler) and deliver events (like `webContents.send`). Never used in release builds (see `e2e::enabled`).
pub fn init_script_e2e(c: &Contract) -> String {
    script(c, true)
}

fn script(c: &Contract, e2e: bool) -> String {
    let channels = serde_json::to_string(&c.channels).unwrap();
    let events = serde_json::to_string(&c.events).unwrap();
    let e2e = if e2e { "true" } else { "false" };
    format!(
        r#"(() => {{
  'use strict';
  if (window.top !== window || Object.prototype.hasOwnProperty.call(window, 'orbyte')) return;
  const T = window.__TAURI_INTERNALS__;
  if (!T) return;
  const invoke = T.invoke.bind(T);
  const transform = T.transformCallback.bind(T);
  const unregister = typeof T.unregisterCallback === 'function' ? T.unregisterCallback.bind(T) : () => {{}};
  const CHANNELS = {channels};
  const EVENTS = Object.freeze({events});
  const api = {{}};
  const E2E = {e2e};
  const local = new Map();
  if (E2E) {{
    Object.defineProperty(window, '__orbyteE2e', {{ value: Object.freeze({{
      emit(name, payload) {{ for (const cb of local.get(name) ?? []) {{ try {{ cb(payload); }} catch {{}} }} }},
    }}), enumerable: false }});
  }}
  for (const channel of CHANNELS) {{
    const [ns, method] = channel.split(':');
    (api[ns] ??= {{}})[method] = (arg) => {{
      const a = arg === undefined ? null : arg;
      const real = () => invoke('ipc', {{ channel, arg: a }});
      // The harness answers channels a spec stubbed and passes the rest through (it outlives page reloads).
      if (E2E && typeof window.__orbyteE2eCall === 'function') return window.__orbyteE2eCall(channel, a).then((r) => (r && r.__orbyteE2ePass ? real() : r));
      return real();
    }};
  }}
  api.events = {{
    on(name, cb) {{
      if (typeof name !== 'string' || !EVENTS.includes(name) || typeof cb !== 'function') throw new TypeError('Unknown event');
      let id = null;
      let dead = false;
      if (E2E) {{ if (!local.has(name)) local.set(name, new Set()); local.get(name).add(cb); }}
      const handler = transform((e) => {{ if (!dead) cb(e && e.payload); }});
      const drop = () => {{
        unregister(handler);
        invoke('plugin:event|unlisten', {{ event: name, eventId: id }}).catch(() => {{}});
      }};
      invoke('plugin:event|listen', {{ event: name, target: {{ kind: 'Any' }}, handler }}).then((i) => {{ id = i; if (dead) drop(); }}, () => {{}});
      return () => {{ if (dead) return; dead = true; if (E2E) local.get(name)?.delete(cb); if (id !== null) drop(); }};
    }},
  }};
  for (const ns of Object.values(api)) Object.freeze(ns);
  Object.defineProperty(window, 'orbyte', {{ value: Object.freeze(api), writable: false, configurable: false, enumerable: true }});
}})();
"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn script_lists_every_contract_channel_and_event() {
        let c = contract();
        assert!(c.channels.len() > 150 && c.events.contains(&"terminal:data".to_string()));
        let s = init_script(&c);
        for ch in &c.channels {
            assert!(s.contains(&format!("\"{ch}\"")), "{ch}");
        }
        assert!(s.contains("throw new TypeError('Unknown event')"));
        assert!(s.contains("Object.freeze(api)"));
        assert!(!s.contains("__TAURI_INTERNALS__.invoke("), "internals are captured once");
        assert!(s.contains("const E2E = false;"), "release script has the test hooks switched off");
        assert!(init_script_e2e(&c).contains("const E2E = true;"));
    }
}
