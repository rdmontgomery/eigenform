//! Answering Claude Code's folder-trust question for sessions the daemon launches.
//!
//! Recording trust in `~/.claude.json` races every running session, each of which
//! rewrites that file from its own copy, so a launcher's entry can vanish before the new
//! session reads it. Instead the daemon watches a session it launched and, when the
//! folder sits under a root the user listed in `~/.eigenform/trust.json`, selects "Yes"
//! on the trust screen itself. The policy (which roots) stays the user's; nothing else
//! is answered.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::host::LivePty;

/// How long a launched session is watched for the trust screen.
const WATCH_FOR: Duration = Duration::from_secs(60);
const POLL: Duration = Duration::from_millis(250);

/// The roots in `trust.json` (`{"roots": ["~/work", "/abs/path"]}`), with a leading
/// `~/` expanded against `home`. A missing or unreadable file means no roots.
pub fn read_roots(file: &Path, home: Option<&Path>) -> Vec<PathBuf> {
    #[derive(serde::Deserialize)]
    struct TrustFile {
        #[serde(default)]
        roots: Vec<String>,
    }
    let Ok(text) = std::fs::read_to_string(file) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<TrustFile>(&text) else {
        return Vec::new();
    };
    parsed
        .roots
        .iter()
        .map(|r| r.trim())
        .filter(|r| !r.is_empty())
        .filter_map(|r| match (r.strip_prefix("~/"), home) {
            (Some(rest), Some(h)) => Some(h.join(rest)),
            (Some(_), None) => None,
            (None, _) if r == "~" => home.map(Path::to_path_buf),
            (None, _) => Some(PathBuf::from(r)),
        })
        .filter(|p| p.is_absolute())
        .collect()
}

/// Whether `cwd` is one of `roots` or sits below one. Compares both as given and with
/// symlinks resolved, so `/tmp` vs `/private/tmp` style aliases still match.
pub fn covered(cwd: &Path, roots: &[PathBuf]) -> bool {
    let real = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let cwd_real = real(cwd);
    roots
        .iter()
        .any(|r| cwd.starts_with(r) || cwd_real.starts_with(real(r)))
}

/// Whether the screen is Claude Code's folder-trust question with "Yes" selected, so
/// pressing Enter accepts. Both are required: the question, and the `❯` on a numbered
/// "Yes" row. Any other selector (a permission prompt, a plan) is never answered.
pub fn yes_selected_on_trust_screen(rows: &[String]) -> bool {
    let asks = rows.iter().any(|r| r.contains("Do you trust"));
    let yes_selected = rows.iter().any(|r| {
        let Some(after) = r.trim_start().strip_prefix('❯') else {
            return false;
        };
        let after = after.trim_start();
        let digits = after.chars().take_while(char::is_ascii_digit).count();
        digits > 0
            && after[digits..]
                .trim_start_matches('.')
                .trim_start()
                .starts_with("Yes")
    });
    asks && yes_selected
}

/// Watch `live` for up to [`WATCH_FOR`] and press Enter once on the trust screen. Returns
/// at the first answer, when the child exits, or at the deadline.
pub fn answer_when_asked(live: Arc<LivePty>, on_answer: impl FnOnce() + Send + 'static) {
    tokio::spawn(async move {
        let deadline = tokio::time::Instant::now() + WATCH_FOR;
        while tokio::time::Instant::now() < deadline {
            tokio::time::sleep(POLL).await;
            if live.exited_at().is_some() {
                return;
            }
            if yes_selected_on_trust_screen(&live.screen_rows()) {
                if live.write_input(b"\r").is_ok() {
                    on_answer();
                }
                return;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(lines: &[&str]) -> Vec<String> {
        lines.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn answers_only_the_trust_question_with_yes_selected() {
        let trust = rows(&[
            "Do you trust this folder?",
            "",
            " ❯ 1. Yes, I trust this folder",
            "   2. No, exit",
        ]);
        assert!(yes_selected_on_trust_screen(&trust));

        let no_selected = rows(&[
            "Do you trust this folder?",
            "   1. Yes, I trust this folder",
            " ❯ 2. No, exit",
        ]);
        assert!(!yes_selected_on_trust_screen(&no_selected));

        let permission = rows(&["Do you want to make this edit?", " ❯ 1. Yes", "   2. No"]);
        assert!(!yes_selected_on_trust_screen(&permission));
    }

    #[test]
    fn roots_expand_home_and_skip_relative_entries() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("trust.json");
        std::fs::write(
            &file,
            r#"{"roots": ["~/work", "/abs/code", "relative", " ", "~"]}"#,
        )
        .unwrap();
        let home = Path::new("/home/me");
        assert_eq!(
            read_roots(&file, Some(home)),
            vec![
                PathBuf::from("/home/me/work"),
                PathBuf::from("/abs/code"),
                PathBuf::from("/home/me"),
            ]
        );
        assert!(read_roots(&dir.path().join("missing.json"), Some(home)).is_empty());
        std::fs::write(&file, "not json").unwrap();
        assert!(read_roots(&file, Some(home)).is_empty());
    }

    #[test]
    fn covered_means_at_or_below_a_root() {
        let roots = vec![PathBuf::from("/home/me/work")];
        assert!(covered(Path::new("/home/me/work"), &roots));
        assert!(covered(Path::new("/home/me/work/app/feat-x"), &roots));
        assert!(!covered(Path::new("/home/me/workshop/app"), &roots));
        assert!(!covered(Path::new("/home/me/projects/app"), &roots));
        assert!(!covered(Path::new("/home/me/work/app"), &[]));
    }
}
