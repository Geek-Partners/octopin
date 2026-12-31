//! `a.localeCompare(b)`: names in the order people expect, in the language that Node would take from the environment.

use std::cmp::Ordering;
use std::sync::LazyLock;

use icu_collator::CollatorBorrowed;
use icu_collator::options::CollatorOptions;
use icu_locale_core::Locale;

/// The language in LC_ALL, LC_MESSAGES or LANG. launchd sets none of them, and then it is English.
fn language() -> Option<Locale> {
    let set = ["LC_ALL", "LC_MESSAGES", "LANG"].iter().find_map(|name| std::env::var(name).ok())?;
    let name = set.split(['.', '@']).next().unwrap_or("").replace('_', "-");
    name.parse().ok()
}

static COLLATOR: LazyLock<Option<CollatorBorrowed<'static>>> = LazyLock::new(|| {
    let make = |locale: &Locale| CollatorBorrowed::try_new(locale.into(), CollatorOptions::default()).ok();
    language().and_then(|l| make(&l)).or_else(|| make(&Locale::UNKNOWN))
});

pub fn compare(a: &str, b: &str) -> Ordering {
    COLLATOR.as_ref().map_or_else(|| a.cmp(b), |c| c.compare(a, b))
}

#[cfg(test)]
mod tests {
    #[test]
    fn sorts_as_node_does_in_english() {
        let mut names = ["b", "A", "a", "B", "אבג", "é", "1", "10", "2", "_x", "-y", "Z", "z", " q", "(k)", "😀"];
        names.sort_by(|a, b| super::compare(a, b));
        // What Node 24 answers.
        assert_eq!(names, [" q", "_x", "-y", "(k)", "😀", "1", "10", "2", "a", "A", "b", "B", "é", "z", "Z", "אבג"]);
    }
}
