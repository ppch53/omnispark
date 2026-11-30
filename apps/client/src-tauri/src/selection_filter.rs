//! Selection gate (pure): blacklist / secure-input / secure-field / min-chars /
//! truncation. Inputs are collected natively by the caller; everything here is
//! exhaustively unit-testable.

use crate::ipc::MAX_NATIVE_SELECTION_CHARS;

pub const BUILTIN_BLACKLIST: &[&str] = &[
    // own app
    "io.qzz.ppch.omnispark",
    // terminals
    "com.apple.Terminal",
    "com.googlecode.iterm2",
    "dev.warp.Warp-Stable",
    "net.kovidgoyal.kitty",
    "com.github.wez.wezterm",
    "org.alacritty",
    "io.alacritty",
    "com.mitchellh.ghostty",
    // secrets
    "com.1password.1password",
    "com.agilebits.onepassword7",
    "com.apple.keychainaccess",
    "com.apple.Passwords",
    "com.bitwarden.desktop",
    "in.sinew.Enpass-Desktop",
    "com.lastpass.LastPass",
];

/// bundle ids where ⌘C does not copy text (Finder copies files)
pub const CLIPBOARD_FALLBACK_DENYLIST: &[&str] = &["com.apple.finder"];

/// Pure decision for the clipboard fallback (§13): the frontmost app must not
/// be denylisted and its menu bar must expose an enabled Copy item.
pub fn clipboard_fallback_allowed(bundle_id: Option<&str>, copy_menu_enabled: bool) -> bool {
    if let Some(b) = bundle_id {
        if CLIPBOARD_FALLBACK_DENYLIST.iter().any(|d| d == &b) {
            return false;
        }
    }
    copy_menu_enabled
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RejectReason {
    Disabled,
    AccessibilityNotTrusted,
    FrontmostIsSelf,
    Blacklisted,
    SecureInput,
    SecureTextField,
    Empty,
    TooShort,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FilterOutcome {
    Reject(RejectReason),
    Accept { text: String, truncated: bool },
}

#[derive(Clone, Copy)]
pub struct FilterInput<'a> {
    pub enabled: bool,
    pub ax_trusted: bool,
    pub frontmost_is_self: bool,
    pub bundle_id: Option<&'a str>,
    pub app_name: Option<&'a str>,
    pub secure_input_enabled: bool,
    pub focused_role: Option<&'a str>,
    pub focused_subrole: Option<&'a str>,
    pub user_blacklist: &'a [String],
    pub raw_text: &'a str,
    pub min_chars: usize,
}

/// Case-insensitive exact match against bundle id or app display name,
/// over BUILTIN ∪ user entries.
pub fn is_blacklisted(bundle_id: Option<&str>, app_name: Option<&str>, user: &[String]) -> bool {
    let matches = |entry: &str| {
        let e = entry.to_lowercase();
        bundle_id.is_some_and(|b| b.to_lowercase() == e)
            || app_name.is_some_and(|n| n.to_lowercase() == e)
    };
    BUILTIN_BLACKLIST.iter().any(|b| matches(b)) || user.iter().any(|u| matches(u))
}

fn is_secure_field(role: Option<&str>, subrole: Option<&str>) -> bool {
    if role == Some("AXSecureTextField") {
        return true;
    }
    if role == Some("AXTextField") {
        if let Some(sr) = subrole {
            return sr.to_lowercase().contains("secure");
        }
    }
    false
}

/// Truncate to at most `max_units` UTF-16 code units without splitting a
/// surrogate pair. Returns (text, truncated).
pub fn truncate_utf16(text: &str, max_units: usize) -> (String, bool) {
    let mut units = 0usize;
    let mut end = text.len();
    let mut truncated = false;
    for (idx, ch) in text.char_indices() {
        let u = ch.len_utf16();
        if units + u > max_units {
            end = idx;
            truncated = true;
            break;
        }
        units += u;
    }
    if !truncated && text.encode_utf16().count() > max_units {
        // exact-fit edge: loop ended without break but the string continues
        truncated = true;
    }
    (text[..end].to_string(), truncated)
}

pub fn filter(input: &FilterInput) -> FilterOutcome {
    if !input.enabled {
        return FilterOutcome::Reject(RejectReason::Disabled);
    }
    if !input.ax_trusted {
        return FilterOutcome::Reject(RejectReason::AccessibilityNotTrusted);
    }
    if input.frontmost_is_self {
        return FilterOutcome::Reject(RejectReason::FrontmostIsSelf);
    }
    if is_blacklisted(input.bundle_id, input.app_name, input.user_blacklist) {
        return FilterOutcome::Reject(RejectReason::Blacklisted);
    }
    if input.secure_input_enabled {
        return FilterOutcome::Reject(RejectReason::SecureInput);
    }
    if is_secure_field(input.focused_role, input.focused_subrole) {
        return FilterOutcome::Reject(RejectReason::SecureTextField);
    }
    let trimmed = input.raw_text.trim();
    if trimmed.is_empty() {
        return FilterOutcome::Reject(RejectReason::Empty);
    }
    if trimmed.chars().count() < input.min_chars {
        return FilterOutcome::Reject(RejectReason::TooShort);
    }
    let (text, truncated) = truncate_utf16(trimmed, MAX_NATIVE_SELECTION_CHARS);
    FilterOutcome::Accept { text, truncated }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base<'a>() -> FilterInput<'a> {
        FilterInput {
            enabled: true,
            ax_trusted: true,
            frontmost_is_self: false,
            bundle_id: Some("com.example.editor"),
            app_name: Some("Editor"),
            secure_input_enabled: false,
            focused_role: Some("AXTextArea"),
            focused_subrole: None,
            user_blacklist: &[],
            raw_text: "hello world",
            min_chars: 2,
        }
    }

    fn accept_text(i: &FilterInput) -> Option<(String, bool)> {
        match filter(i) {
            FilterOutcome::Accept { text, truncated } => Some((text, truncated)),
            FilterOutcome::Reject(_) => None,
        }
    }

    #[test]
    fn happy_path() {
        assert_eq!(
            accept_text(&base()),
            Some(("hello world".to_string(), false))
        );
    }

    #[test]
    fn disabled_gate() {
        let mut i = base();
        i.enabled = false;
        assert_eq!(filter(&i), FilterOutcome::Reject(RejectReason::Disabled));
    }

    #[test]
    fn ax_untrusted_gate() {
        let mut i = base();
        i.ax_trusted = false;
        assert_eq!(
            filter(&i),
            FilterOutcome::Reject(RejectReason::AccessibilityNotTrusted)
        );
    }

    #[test]
    fn frontmost_self_gate() {
        let mut i = base();
        i.frontmost_is_self = true;
        assert_eq!(
            filter(&i),
            FilterOutcome::Reject(RejectReason::FrontmostIsSelf)
        );
    }

    #[test]
    fn builtin_blacklist_bundle_id_case_insensitive() {
        let mut i = base();
        i.bundle_id = Some("Com.Apple.Terminal");
        assert_eq!(filter(&i), FilterOutcome::Reject(RejectReason::Blacklisted));
    }

    #[test]
    fn user_blacklist_matches_app_name_case_insensitive() {
        let mut i = base();
        let blacklist = ["editor".to_string()];
        i.user_blacklist = &blacklist;
        assert_eq!(filter(&i), FilterOutcome::Reject(RejectReason::Blacklisted));
    }

    #[test]
    fn clipboard_fallback_gates() {
        use super::clipboard_fallback_allowed;
        assert!(!clipboard_fallback_allowed(Some("com.apple.finder"), true));
        assert!(!clipboard_fallback_allowed(Some("com.example.app"), false));
        assert!(clipboard_fallback_allowed(Some("com.example.app"), true));
        assert!(clipboard_fallback_allowed(None, true));
    }

    #[test]
    fn user_blacklist_matches_bundle_id() {
        let mut i = base();
        let blacklist2 = ["com.example.editor".to_string()];
        i.user_blacklist = &blacklist2;
        assert_eq!(filter(&i), FilterOutcome::Reject(RejectReason::Blacklisted));
    }

    #[test]
    fn user_blacklist_does_not_remove_builtin() {
        // even with an empty user list, builtin entries apply — and user entries
        // can never unblock them (matching is a pure union)
        assert!(is_blacklisted(Some("com.apple.Terminal"), None, &[]));
        assert!(is_blacklisted(Some("com.bitwarden.desktop"), None, &[]));
        assert!(is_blacklisted(
            Some("com.1password.1password"),
            Some("1Password"),
            &[]
        ));
        assert!(!is_blacklisted(Some("com.example.ok"), Some("Ok"), &[]));
    }

    #[test]
    fn secure_input_gate() {
        let mut i = base();
        i.secure_input_enabled = true;
        assert_eq!(filter(&i), FilterOutcome::Reject(RejectReason::SecureInput));
    }

    #[test]
    fn secure_text_field_role() {
        let mut i = base();
        i.focused_role = Some("AXSecureTextField");
        assert_eq!(
            filter(&i),
            FilterOutcome::Reject(RejectReason::SecureTextField)
        );
    }

    #[test]
    fn secure_subrole_on_plain_textfield() {
        let mut i = base();
        i.focused_role = Some("AXTextField");
        i.focused_subrole = Some("AXSecureTextField");
        assert_eq!(
            filter(&i),
            FilterOutcome::Reject(RejectReason::SecureTextField)
        );
    }

    #[test]
    fn non_secure_textfield_passes() {
        let mut i = base();
        i.focused_role = Some("AXTextField");
        i.focused_subrole = Some("AXSearchField");
        assert!(accept_text(&i).is_some());
    }

    #[test]
    fn empty_after_trim_rejected() {
        let mut i = base();
        i.raw_text = "   \n\t ";
        assert_eq!(filter(&i), FilterOutcome::Reject(RejectReason::Empty));
    }

    #[test]
    fn min_chars_enforced_on_trimmed() {
        let mut i = base();
        i.raw_text = "  ab  ";
        i.min_chars = 3;
        assert_eq!(filter(&i), FilterOutcome::Reject(RejectReason::TooShort));
        i.min_chars = 2;
        assert_eq!(accept_text(&i), Some(("ab".to_string(), false)));
    }

    #[test]
    fn chars_count_not_bytes() {
        let mut i = base();
        i.raw_text = "日本語"; // 3 chars, 9 bytes
        i.min_chars = 4;
        assert_eq!(filter(&i), FilterOutcome::Reject(RejectReason::TooShort));
        i.min_chars = 3;
        assert!(accept_text(&i).is_some());
    }

    #[test]
    fn truncation_at_utf16_units_no_surrogate_split() {
        // 'a' repeated then an astral char (2 UTF-16 units) crossing the limit
        let mut s = "a".repeat(MAX_NATIVE_SELECTION_CHARS - 1);
        s.push('😀'); // 2 units — would reach limit+1
        s.push('z');
        let (out, truncated) = truncate_utf16(&s, MAX_NATIVE_SELECTION_CHARS);
        assert!(truncated);
        assert_eq!(out.encode_utf16().count(), MAX_NATIVE_SELECTION_CHARS - 1);
        assert!(out.ends_with('a'));
        // exact fit of a BMP string is not truncated
        let exact = "b".repeat(MAX_NATIVE_SELECTION_CHARS);
        let (out2, truncated2) = truncate_utf16(&exact, MAX_NATIVE_SELECTION_CHARS);
        assert!(!truncated2);
        assert_eq!(out2.len(), MAX_NATIVE_SELECTION_CHARS);
        // astral char fitting exactly
        let mut s2 = "a".repeat(MAX_NATIVE_SELECTION_CHARS - 2);
        s2.push('😀');
        let (out3, truncated3) = truncate_utf16(&s2, MAX_NATIVE_SELECTION_CHARS);
        assert!(!truncated3);
        assert!(out3.ends_with('😀'));
    }
}
