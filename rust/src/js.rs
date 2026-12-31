//! What JavaScript does with text, numbers and dates, where the files, the addresses and the answers depend on it.
//!
//! A JavaScript string can hold half of a surrogate pair, for example when a text was cut in the middle of an emoji, and
//! comments in a library do hold such halves, as `\ud83d` in the JSON. A Rust string cannot, so here a half is one
//! character of the last private-use area (U+10F800 to U+10FFFF). `json` writes it back as the escape it was, and
//! `to_utf8` as U+FFFD, as Node does.
//!
//! A real character of that area is its two halves in here, as it is in JavaScript. So text comes in through `keep` (or
//! `util::utf8`, or the JSON reader) and leaves through `to_utf8`, paths included, and nothing is changed on the way.

use std::borrow::Cow;
use std::cmp::Ordering;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const LONE: u32 = 0x10F800;

/// The character for half a surrogate pair, `unit` being 0xD800 to 0xDFFF.
pub fn lone(unit: u32) -> char {
    char::from_u32(LONE + (unit - 0xD800)).unwrap_or(char::REPLACEMENT_CHARACTER)
}

/// The surrogate that `c` stands for, if it does.
pub fn lone_unit(c: char) -> Option<u32> {
    (c as u32 >= LONE).then(|| c as u32 - LONE + 0xD800)
}

/// Adds a character that comes from outside: one of the area above as its two halves.
pub fn push(out: &mut String, c: char) {
    if lone_unit(c).is_some() {
        let mut halves = [0; 2];
        c.encode_utf16(&mut halves);
        out.extend(halves.map(|unit| lone(u32::from(unit))));
    } else {
        out.push(c);
    }
}

/// Text from outside, as it is kept in here.
pub fn keep(text: String) -> String {
    if !text.as_bytes().contains(&0xF4) || !text.chars().any(|c| lone_unit(c).is_some()) {
        return text;
    }
    let mut out = String::with_capacity(text.len() + 4);
    text.chars().for_each(|c| push(&mut out, c));
    out
}

/// The character that two halves at the start of the text make together.
fn pair(text: &str) -> Option<char> {
    let mut halves = text.chars().map_while(lone_unit);
    let (high, low) = (halves.next()?, halves.next()?);
    if !(0xD800..0xDC00).contains(&high) || !(0xDC00..0xE000).contains(&low) {
        return None;
    }
    char::from_u32(0x10000 + ((high - 0xD800) << 10) + (low - 0xDC00))
}

pub fn is_pair(text: &str) -> bool {
    pair(text).is_some()
}

/// `[...text].length`: characters, not UTF-16 units.
pub fn count(text: &str) -> usize {
    let pairs =
        if text.as_bytes().contains(&0xF4) { text.char_indices().filter(|(at, _)| is_pair(&text[*at..])).count() } else { 0 };
    text.chars().count() - pairs
}

fn units(c: char) -> usize {
    if lone_unit(c).is_some() { 1 } else { c.len_utf16() }
}

/// `text.length`
pub fn length(text: &str) -> usize {
    text.chars().map(units).sum()
}

/// `text.slice(0, end)`: counted in UTF-16 units, so it may leave half a character.
pub fn slice_to(text: &str, end: usize) -> Cow<'_, str> {
    let mut left = end;
    for (at, c) in text.char_indices() {
        let size = units(c);
        if size > left {
            if left == 0 {
                return Cow::Borrowed(&text[..at]);
            }
            let mut cut = text[..at].to_owned();
            cut.push(lone(0xD800 + ((c as u32 - 0x10000) >> 10)));
            return Cow::Owned(cut);
        }
        left -= size;
    }
    Cow::Borrowed(text)
}

/// The text as Node writes it to a file or an answer: UTF-8, with U+FFFD for half a character.
pub fn to_utf8(text: &str) -> Cow<'_, str> {
    // In UTF-8 the last private-use area starts with this byte. Looking for it is much faster than reading characters.
    if !text.as_bytes().contains(&0xF4) || !text.chars().any(|c| lone_unit(c).is_some()) {
        return Cow::Borrowed(text);
    }
    let (mut out, mut rest) = (String::with_capacity(text.len()), text.chars());
    while let Some(c) = rest.clone().next() {
        let whole = pair(rest.as_str());
        out.push(whole.unwrap_or(if lone_unit(c).is_some() { char::REPLACEMENT_CHARACTER } else { c }));
        rest.nth(usize::from(whole.is_some()));
    }
    Cow::Owned(out)
}

/// The same for a text that is not needed any more, without a copy of a large one.
pub fn into_utf8(text: String) -> Vec<u8> {
    match to_utf8(&text) {
        Cow::Owned(changed) => changed.into_bytes(),
        Cow::Borrowed(_) => text.into_bytes(),
    }
}

/// `\s` in a regular expression, and what `trim` takes away.
pub fn is_space(c: char) -> bool {
    matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}

/// The order of `sort()` without a function: by UTF-16 units.
pub fn cmp_units(a: &str, b: &str) -> Ordering {
    let next = |c: char| lone_unit(c).unwrap_or(c as u32);
    // Characters above U+FFFF start with a surrogate, which sorts before U+E000.
    let key = |c: char| match next(c) {
        high @ 0x10000.. => (0xD800 + ((high - 0x10000) >> 10), 0xDC00 + ((high - 0x10000) & 0x3FF)),
        one => (one, 0),
    };
    a.chars().map(key).cmp(b.chars().map(key))
}

/// `Math.round`: halves go up, also below zero.
pub fn round(n: f64) -> f64 {
    let floor = n.floor();
    let rounded = if n - floor >= 0.5 { floor + 1.0 } else { floor };
    if rounded == 0.0 && n.is_sign_negative() { -0.0 } else { rounded }
}

/// `String(n)`
pub fn number(n: f64) -> String {
    if n.is_nan() {
        return "NaN".into();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    if n == 0.0 {
        return "0".into();
    }
    // Both languages write the shortest digits that give the same number back; only where they put the point differs.
    let text = format!("{:e}", n.abs());
    let (mantissa, exponent) = text.split_once('e').unwrap_or((&text, "0"));
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let point = exponent.parse::<i32>().unwrap_or(0) + 1;
    let count = digits.len() as i32;
    let sign = if n < 0.0 { "-" } else { "" };
    if count <= point && point <= 21 {
        format!("{sign}{digits}{}", "0".repeat((point - count) as usize))
    } else if 0 < point && point <= 21 {
        format!("{sign}{}.{}", &digits[..point as usize], &digits[point as usize..])
    } else if -6 < point && point <= 0 {
        format!("{sign}0.{}{digits}", "0".repeat(-point as usize))
    } else {
        let e = point - 1;
        let tail = if count == 1 { String::new() } else { format!(".{}", &digits[1..]) };
        format!("{sign}{}{tail}e{}{}", &digits[..1], if e < 0 { "-" } else { "+" }, e.abs())
    }
}

/// `n.toString(36)`
pub fn base36(mut n: u128) -> String {
    let mut out = Vec::new();
    loop {
        out.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(n % 36) as usize]);
        n /= 36;
        if n == 0 {
            break;
        }
    }
    out.iter().rev().map(|b| *b as char).collect()
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

// ---- Time ----

/// `Date.now()`
pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or(Duration::ZERO).as_millis() as u64
}

/// `new Date(ms).toISOString()`
pub fn iso(ms: f64) -> String {
    let ms = ms.trunc() as i64;
    let (days, rest) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    // Days to a date, counted in eras of 400 years that start in March.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let (h, m, s) = (rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60);
    format!("{year:04}-{month:02}-{day:02}T{h:02}:{m:02}:{s:02}.{:03}Z", rest % 1000)
}

/// `new Date().toISOString()`
pub fn now_iso() -> String {
    iso(now_ms() as f64)
}

// ---- Addresses ----

fn percent(out: &mut String, text: &str, plain: &[u8]) {
    for &b in to_utf8(text).as_bytes() {
        if b.is_ascii_alphanumeric() || plain.contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
}

/// `encodeURIComponent`
pub fn encode_component(text: &str) -> String {
    let mut out = String::new();
    percent(&mut out, text, b"-_.!~*'()");
    out
}

fn hex_pair(bytes: &[u8]) -> Option<u8> {
    let digit = |b: &u8| (*b as char).to_digit(16);
    Some((digit(bytes.first()?)? * 16 + digit(bytes.get(1)?)?) as u8)
}

/// `decodeURIComponent`, or None where that throws.
pub fn decode_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            out.push(hex_pair(&bytes[at + 1..])?);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok().map(keep)
}

/// `new URLSearchParams(query)`, in order.
pub fn parse_query(query: &str) -> Vec<(String, String)> {
    let decode = |text: &str| {
        let bytes = text.as_bytes();
        let mut out = Vec::with_capacity(bytes.len());
        let mut at = 0;
        while at < bytes.len() {
            match (bytes[at], hex_pair(&bytes[at + 1..])) {
                (b'%', Some(b)) => {
                    out.push(b);
                    at += 2;
                }
                (b'+', _) => out.push(b' '),
                (b, _) => out.push(b),
            }
            at += 1;
        }
        keep(String::from_utf8_lossy(&out).into_owned())
    };
    let query = query.strip_prefix('?').unwrap_or(query);
    query
        .split('&')
        .filter(|part| !part.is_empty())
        .map(|part| part.split_once('=').unwrap_or((part, "")))
        .map(|(k, v)| (decode(k), decode(v)))
        .collect()
}

pub fn query_get(query: &[(String, String)], key: &str) -> Option<String> {
    query.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone())
}

/// `new URLSearchParams(pairs).toString()`, with `space` for a space ("+" there; "%20" in links to a frame).
pub fn write_query(pairs: &[(&str, &str)], space: &str) -> String {
    let form = |text: &str| {
        let mut out = String::new();
        percent(&mut out, text, b"-_.* ");
        // "%2B" is a plus, so every space left is a real one.
        out.replace(' ', space)
    };
    pairs.iter().map(|(k, v)| format!("{}={}", form(k), form(v))).collect::<Vec<_>>().join("&")
}

// ---- Base64 ----

const STANDARD: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const URL_SAFE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn encode64(bytes: &[u8], letters: &[u8; 64], pad: bool) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for part in bytes.chunks(3) {
        let n = (u32::from(part[0]) << 16) | (u32::from(*part.get(1).unwrap_or(&0)) << 8) | u32::from(*part.get(2).unwrap_or(&0));
        for i in 0..4 {
            if i <= part.len() {
                out.push(letters[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else if pad {
                out.push('=');
            }
        }
    }
    out
}

pub fn base64(bytes: &[u8]) -> String {
    encode64(bytes, STANDARD, true)
}

pub fn base64url(bytes: &[u8]) -> String {
    encode64(bytes, URL_SAFE, false)
}

/// `Buffer.from(text, 'base64')`: both alphabets, anything else is passed over, and it ends at the first "=".
pub fn from_base64(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    let (mut bits, mut have) = (0u32, 0);
    for b in text.bytes() {
        let value = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        bits = bits << 6 | u32::from(value);
        have += 6;
        if have >= 8 {
            have -= 8;
            out.push((bits >> have) as u8);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_as_javascript_writes_them() {
        for (n, text) in [
            (1.0, "1"),
            (-0.0, "0"),
            (0.1, "0.1"),
            (1e21, "1e+21"),
            (1e20, "100000000000000000000"),
            (1.5e-7, "1.5e-7"),
            (0.000001, "0.000001"),
            (123456.789, "123456.789"),
            (12345678901234567890.0, "12345678901234567000"),
            (-2.5e25, "-2.5e+25"),
            (1766875123456.789, "1766875123456.789"),
        ] {
            assert_eq!(number(n), text);
        }
        assert_eq!([round(2.5), round(-1.5), round(-0.5), round(0.49999999999999994)].map(number), ["3", "-1", "0", "0"]);
        assert_eq!(base36(35), "z");
        assert_eq!(base36(36), "10");
    }

    #[test]
    fn text_is_counted_and_cut_in_utf16() {
        assert_eq!(length("שלום😀"), 6);
        assert_eq!(slice_to("ab😀c", 4), "ab😀");
        let half = slice_to("ab😀c", 3);
        assert_eq!(length(&half), 3);
        assert_eq!(to_utf8(&half), "ab\u{fffd}");
        assert_eq!(trim("\u{feff} a\u{85} \n"), "a\u{85}");
        assert_eq!(cmp_units("\u{e000}", "😀"), Ordering::Greater);
    }

    #[test]
    fn dates_and_addresses() {
        assert_eq!(iso(0.0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso(1_798_495_281_477.9), "2026-12-28T22:01:21.477Z");
        assert_eq!(iso(951_782_400_000.0), "2000-02-29T00:00:00.000Z");
        assert_eq!(decode_component("%D7%A9 a"), Some("ש a".into()));
        assert_eq!([decode_component("%"), decode_component("%ff"), decode_component("%zz")], [None, None, None]);
        assert_eq!(
            parse_query("a=1+2&b=%zz&c"),
            [("a", "1 2"), ("b", "%zz"), ("c", "")].map(|(k, v)| (k.to_owned(), v.to_owned()))
        );
        assert_eq!(write_query(&[("board", "01 Web+ש~*")], "%20"), "board=01%20Web%2B%D7%A9%7E*");
        assert_eq!(encode_component("a b'(ש)"), "a%20b'(%D7%A9)");
    }

    #[test]
    fn base64_both_ways() {
        for text in ["", "a", "ab", "abc", "abcd"] {
            assert_eq!(from_base64(&base64(text.as_bytes())), text.as_bytes());
        }
        assert_eq!(base64(b"a"), "YQ==");
        assert_eq!(base64url(&[0xfb, 0xff]), "-_8");
        assert_eq!(from_base64("Y W\nJj*ZA==ignored"), b"abcd");
    }
}
