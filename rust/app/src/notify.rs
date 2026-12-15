//! Windows toast notifications (Electron's `new Notification({ title: 'Orbyte', body })`). Only fixed texts are shown:
//! the body must be one of `allowed` (never model output or file names).
use regex::Regex;

/// The only bodies a notification may carry.
pub fn allowed(body: &str) -> bool {
    static N: once_cell::sync::Lazy<Regex> = once_cell::sync::Lazy::new(|| Regex::new(r"^[1-9][0-9]{0,2} sessions need you\.$").unwrap());
    matches!(body, "An agent run finished." | "An agent run failed." | "A session needs you.") || N.is_match(body)
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}

pub fn toast_xml(body: &str) -> String {
    format!(r#"<toast><visual><binding template="ToastGeneric"><text>Orbyte</text><text>{}</text></binding></visual></toast>"#, escape(body))
}

/// The app id toasts are shown under: the installer's shortcut carries the bundle identifier; a dev build has no
/// shortcut, so it borrows PowerShell's registered id (what Tauri's notification plugin does in development).
fn app_id() -> &'static str {
    if cfg!(debug_assertions) {
        r"{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe"
    } else {
        "dev.orbyte.ide"
    }
}

#[cfg(windows)]
fn build(body: &str) -> windows::core::Result<windows::UI::Notifications::ToastNotification> {
    use windows::core::HSTRING;
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::UI::Notifications::ToastNotification;
    let doc = XmlDocument::new()?;
    doc.LoadXml(&HSTRING::from(toast_xml(body)))?;
    ToastNotification::CreateToastNotification(&doc)
}

/// Shows the notification on a background thread; refused bodies and failures are ignored (best effort).
pub fn show(body: &str) {
    if !allowed(body) {
        return;
    }
    #[cfg(windows)]
    {
        let body = body.to_string();
        std::thread::spawn(move || {
            use windows::core::HSTRING;
            use windows::UI::Notifications::ToastNotificationManager;
            let r = build(&body).and_then(|t| ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app_id()))?.Show(&t));
            if let Err(e) = r {
                eprintln!("notification not shown: {e}");
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_fixed_bodies_are_allowed() {
        for ok in ["An agent run finished.", "An agent run failed.", "A session needs you.", "3 sessions need you.", "999 sessions need you."] {
            assert!(allowed(ok), "{ok}");
        }
        for bad in ["", "0 sessions need you.", "1000 sessions need you.", "<b>x</b>", "An agent run finished. rm -rf", "Task: fix login"] {
            assert!(!allowed(bad), "{bad}");
        }
        assert!(toast_xml("a<b>&'\"").contains("a&lt;b&gt;&amp;&apos;&quot;"));
    }

    /// The toast document parses and a notification object is created (not shown: no popup during tests).
    #[cfg(windows)]
    #[test]
    fn builds_a_windows_toast() {
        assert!(build("An agent run finished.").is_ok());
    }

    /// Shows one real toast (manual check: `cargo test -p orbyte shows_a_real_toast -- --ignored`).
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn shows_a_real_toast() {
        use windows::core::HSTRING;
        use windows::UI::Notifications::ToastNotificationManager;
        let t = build("An agent run finished.").unwrap();
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app_id())).unwrap().Show(&t).unwrap();
    }
}
