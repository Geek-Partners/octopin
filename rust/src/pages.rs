//! The origin that pages live on, apart from the app. What a page contains is never trusted: every answer is
//! sandboxed, so a page has no access to the app's API even when it is opened in a tab of its own.

use std::sync::Arc;

use crate::http::{Change, Headers, Reply, Req, Site, blocking, extension, send_file, send_text};
use crate::js;
use crate::store::{FileStore, Version, image_page_html};
use crate::util::{Result, app_error, find_all, is_word, not_found, same_secret};

/// Runs inside every page; see src/core/bridge.ts.
const BRIDGE: &str = include_str!("../gen/bridge.js");

pub struct Pages {
    pub store: Arc<FileStore>,
    pub page_key: String,
    /// The app's version, for the ETag of what is changed on its way out.
    pub tag: &'static str,
    /// Tailwind's own script on this computer, when it is there.
    pub tailwind: Option<String>,
}

fn starts_with_ci(text: &str, wanted: &str) -> bool {
    text.len() >= wanted.len() && text.as_bytes()[..wanted.len()].eq_ignore_ascii_case(wanted.as_bytes())
}

fn skip_spaces(text: &str) -> &str {
    text.trim_start_matches(js::is_space)
}

/// The doctype at the start with what is before it: white space and comments. "" when the page has none.
fn doctype(html: &str) -> &str {
    let end_of = |rest: &str| {
        let rest = skip_spaces(rest);
        if !starts_with_ci(rest, "<!doctype") {
            return None;
        }
        rest.find('>').map(|end| html.len() - rest.len() + end + 1)
    };
    if let Some(end) = end_of(html) {
        return &html[..end];
    }
    let start = html.len() - skip_spaces(html).len();
    if !html[start..].starts_with("<!--") {
        return "";
    }
    let end = html[start + 4..].match_indices("-->").find_map(|(at, _)| end_of(&html[start + 4 + at + 3..]));
    &html[..end.unwrap_or(0)]
}

/// The end of the address of Tailwind's script in a script tag, when `text` starts with it.
fn tailwind_address(text: &str) -> Option<usize> {
    let mut rest = text;
    if starts_with_ci(rest, "http") {
        let after = &rest[4..];
        rest = if starts_with_ci(after, "s") { &after[1..] } else { after }.strip_prefix(':')?;
    }
    let address = "//cdn.jsdelivr.net/npm/@tailwindcss/browser";
    if !starts_with_ci(rest, address) {
        return None;
    }
    rest = &rest[address.len()..];
    if let Some(version) = rest.strip_prefix('@') {
        rest = version.trim_start_matches(|c| is_word(c) || matches!(c, '.' | '^' | '~' | '-'));
    }
    if let Some(file) = ["/dist/index.global.min.js", "/dist/index.global.js"].into_iter().find(|file| starts_with_ci(rest, file))
    {
        rest = &rest[file.len()..];
    }
    let ends = rest.chars().next().is_some_and(|c| matches!(c, '"' | '\'' | '>') || js::is_space(c));
    ends.then(|| text.len() - rest.len())
}

/// Points the script tags that load Tailwind at the copy on this computer.
fn local_tailwind(html: &str, files_url: &str) -> String {
    let mut out = String::with_capacity(html.len() + 100);
    let (mut done, mut from) = (0, 0);
    while let Some(tag) = find_all(&html[from..], "<script").next().map(|at| from + at) {
        from = tag + 7;
        if html[from..].chars().next().is_none_or(is_word) {
            continue;
        }
        let inside = &html[from..from + html[from..].find('>').unwrap_or(html.len() - from)];
        let found = find_all(inside, "src").find_map(|at| {
            if inside[..at].chars().next_back().is_some_and(is_word) {
                return None;
            }
            let value = skip_spaces(skip_spaces(&html[from + at + 3..]).strip_prefix('=')?);
            let value = value.strip_prefix(['"', '\'']).unwrap_or(value);
            let start = html.len() - value.len();
            tailwind_address(value).map(|length| (start, start + length))
        });
        if let Some((start, end)) = found {
            out.push_str(&html[done..start]);
            out.push_str(files_url);
            out.push_str("tailwind.js");
            (done, from) = (end, end);
        }
    }
    out.push_str(&html[done..]);
    out
}

/// Adds the bridge before everything else in the page and points Tailwind at the copy on this computer.
pub fn prepare_html(html: &str, files_url: &str) -> String {
    let doctype = doctype(html);
    format!("{doctype}<script src=\"{files_url}bridge.js\"></script>{}", local_tailwind(&html[doctype.len()..], files_url))
}

/// 100vh in a linked stylesheet: the bridge sets --dr-vh on the canvas, and elsewhere it is plain 1vh.
pub fn prepare_css(css: &str) -> String {
    let bytes = css.as_bytes();
    let digits = |from: usize| bytes[from..].iter().take_while(|b| b.is_ascii_digit()).count();
    let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let mut out = String::with_capacity(css.len() + 100);
    let (mut done, mut at) = (0, 0);
    while at < bytes.len() {
        let starts = (bytes[at].is_ascii_digit() || bytes[at] == b'.')
            && !at.checked_sub(1).is_some_and(|p| word(bytes[p]) || matches!(bytes[p], b'.' | b'#'));
        if !starts {
            at += 1;
            continue;
        }
        let mut end = at + digits(at);
        if bytes.get(end) == Some(&b'.') && digits(end + 1) > 0 {
            end += 1 + digits(end + 1);
        }
        let number = &css[at..end];
        let side = usize::from(matches!(bytes.get(end), Some(b's' | b'l' | b'd' | b'S' | b'L' | b'D')));
        let unit_end = end + side + 2;
        let is_unit = bytes.get(end + side..unit_end).is_some_and(|u| u.eq_ignore_ascii_case(b"vh"))
            && !bytes.get(unit_end).copied().is_some_and(word);
        if number.is_empty() || !is_unit {
            at = end.max(at + 1);
            continue;
        }
        out.push_str(&css[done..at]);
        out.push_str(&format!("calc({number} * var(--dr-vh, 1{}))", &css[end..unit_end]));
        (done, at) = (unit_end, unit_end);
    }
    out.push_str(&css[done..]);
    out
}

/// What to show for an address: a file, or a page that is a picture.
enum Found {
    File(String),
    Picture(String),
}

fn find(store: &FileStore, project: &str, version: Version, rest: &[String], past: Option<&str>) -> Result<Option<Found>> {
    let segments: Vec<&str> = rest.iter().map(String::as_str).collect();
    let page = if let ["pages", file] = segments[..] { Some(file) } else { None };
    if let Some(past) = past {
        let Some(file) = page.filter(|_| version == Version::Draft) else { return Ok(None) };
        return Ok(store.resolve_past(project, file.strip_suffix(".html").unwrap_or(file), past)?.map(Found::File));
    }
    if let Some(path) = store.resolve_file(project, version, &segments)? {
        return Ok(Some(Found::File(path)));
    }
    // A page that is a picture is shown through a small page of its own.
    let Some(id) = page.and_then(|file| file.strip_suffix(".html")) else { return Ok(None) };
    let picture = store.image_page(project, version, id).unwrap_or(None);
    Ok(picture.map(|picture| Found::Picture(image_page_html(&picture))))
}

impl Site for Pages {
    async fn answer(self: Arc<Self>, req: &mut Req, headers: &mut Headers) -> Result<Reply> {
        headers.set("Content-Security-Policy", "sandbox allow-scripts allow-forms");
        headers.set("Referrer-Policy", "no-referrer"); // The address holds the key.
        if req.method != "GET" && req.method != "HEAD" {
            return Err(app_error(405, "method", "Pages can only be read."));
        }
        let files_url = format!("/{}/_dr/", self.page_key);
        let mut path = req.path().unwrap_or_default().into_iter();
        let (key, project) = (path.next().unwrap_or_default(), path.next().unwrap_or_default());
        let rest: Vec<String> = path.collect();
        if !same_secret(&key, &self.page_key) {
            return Err(not_found("The page"));
        }
        // A sandboxed page counts as a stranger, so fonts, module scripts and fetch() of its own files need this.
        let shareable = |headers: &mut Headers| headers.set("Access-Control-Allow-Origin", "*");

        if project == "_dr" {
            shareable(headers);
            return match (rest.first().map(String::as_str), &self.tailwind) {
                (Some("bridge.js"), _) => Ok(send_text(headers, "text/javascript; charset=utf-8", "no-cache", BRIDGE.to_owned())),
                (Some("tailwind.js"), Some(tailwind)) => send_file(req, headers, tailwind, None),
                _ => Err(not_found("The file")),
            };
        }

        let version = rest.first().and_then(|v| Version::parse(v)).ok_or_else(|| not_found("The page"))?;
        // "?past=<id>" on a draft page is an earlier copy of it, at the same address so that its ../assets still work.
        let past = js::query_get(&req.query(), "past");
        let is_asset = rest.get(1).is_some_and(|name| name == "assets");
        let store = self.store.clone();
        let found = blocking(move || find(&store, &project, version, &rest[1..], past.as_deref())).await?;
        let path = match found {
            None => return Err(not_found("The page")),
            Some(Found::Picture(html)) => {
                return Ok(send_text(
                    headers,
                    "text/html; charset=utf-8",
                    "no-cache",
                    js::into_utf8(prepare_html(&html, &files_url)),
                ));
            }
            Some(Found::File(path)) => path,
        };
        if is_asset {
            shareable(headers);
        }
        let prepare: &dyn Fn(&str) -> String = match extension(&path).to_lowercase().as_str() {
            ".html" => &|html| prepare_html(html, &files_url),
            ".css" => &prepare_css,
            _ => return send_file(req, headers, &path, None),
        };
        send_file(req, headers, &path, Some(&Change { tag: self.tag, text: prepare }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_bridge_comes_first_and_tailwind_is_local() {
        let ready = |html: &str| prepare_html(html, "/k/_dr/");
        let bridge = "<script src=\"/k/_dr/bridge.js\"></script>";
        assert_eq!(ready("<p>"), format!("{bridge}<p>"));
        assert_eq!(
            ready("\u{feff} <!-- a --> x --> <!DOCTYPE html><p>"),
            format!("\u{feff} <!-- a --> x --> <!DOCTYPE html>{bridge}<p>")
        );
        assert_eq!(ready("<!-- a --><p>"), format!("{bridge}<!-- a --><p>"));
        for (tag, local) in [
            (
                "<script src=\"https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4\"></script>",
                "<script src=\"/k/_dr/tailwind.js\"></script>",
            ),
            (
                "<SCRIPT defer data-src = '//CDN.jsdelivr.net/npm/@tailwindcss/browser@^4.1/dist/index.global.min.js' x>",
                "<SCRIPT defer data-src = '/k/_dr/tailwind.js' x>",
            ),
            ("<script src=http://cdn.jsdelivr.net/npm/@tailwindcss/browser>", "<script src=/k/_dr/tailwind.js>"),
            (
                "<script src=\"https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4/other.js\">",
                "<script src=\"https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4/other.js\">",
            ),
            (
                "<scripts src=\"//cdn.jsdelivr.net/npm/@tailwindcss/browser\">",
                "<scripts src=\"//cdn.jsdelivr.net/npm/@tailwindcss/browser\">",
            ),
            (
                "<script>1</script src=\"//cdn.jsdelivr.net/npm/@tailwindcss/browser\">",
                "<script>1</script src=\"//cdn.jsdelivr.net/npm/@tailwindcss/browser\">",
            ),
        ] {
            assert_eq!(ready(tag), format!("{bridge}{local}"));
        }
    }

    #[test]
    fn heights_of_the_screen_in_a_stylesheet() {
        assert_eq!(
            prepare_css("a{height:100vh;top:-.5DVH}"),
            "a{height:calc(100 * var(--dr-vh, 1vh));top:-calc(.5 * var(--dr-vh, 1DVH))}"
        );
        for same in ["#100vh", "a1vh", "1.2.3vh", "10vhs", "1.vh", "5vw", "ש10 vh", ".", "1"] {
            assert_eq!(prepare_css(same), same);
        }
        assert_eq!(prepare_css("ש1.5svh"), "שcalc(1.5 * var(--dr-vh, 1svh))");
    }
}
