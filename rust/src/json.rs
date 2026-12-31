//! JSON as `JSON.parse` and `JSON.stringify` have it. The files are shared with the Node core, so the order of the keys
//! (whole numbers first, as in every JavaScript object), the numbers and the escapes must come out the same.

use std::collections::{BTreeMap, HashMap};
use std::fmt::Write;

use crate::js;

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Value>),
    Obj(Obj),
}

/// Deeper than any file or request of ours. A limit, because a very deep one would use up the stack.
const MAX_DEPTH: usize = 200;
/// Up to here looking through the keys one by one is faster than a table of them.
const FEW: usize = 32;

/// A JavaScript object: whole numbers first, in order, then the other keys as they came. The parts that most objects do
/// not have are kept apart, so that a value stays small.
#[derive(Clone, Debug, Default)]
#[expect(clippy::box_collection, reason = "most objects have neither, and there are many objects")]
pub struct Obj {
    /// The keys that are whole numbers, with the text they were written with.
    numbered: Option<Box<BTreeMap<u32, (String, Value)>>>,
    entries: Vec<(String, Value)>,
    /// Where each key of `entries` is, once there are many.
    places: Option<Box<HashMap<String, usize>>>,
}

impl PartialEq for Obj {
    fn eq(&self, other: &Self) -> bool {
        self.len() == other.len() && self.iter().eq(other.iter())
    }
}

/// The number a key is, when it is an array index as JavaScript means it.
fn index_of(key: &str) -> Option<u32> {
    if key.is_empty() || key.len() > 10 || (key.len() > 1 && key.starts_with('0')) || !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    key.parse::<u32>().ok().filter(|n| *n != u32::MAX)
}

impl Obj {
    pub fn new() -> Self {
        Self::default()
    }

    fn place(&self, key: &str) -> Option<usize> {
        match &self.places {
            Some(places) => places.get(key).copied(),
            None => self.entries.iter().position(|(k, _)| k == key),
        }
    }

    pub fn get(&self, key: &str) -> Option<&Value> {
        match index_of(key) {
            Some(n) => self.numbered.as_ref()?.get(&n).map(|(_, value)| value),
            None => self.place(key).map(|at| &self.entries[at].1),
        }
    }

    pub fn get_mut(&mut self, key: &str) -> Option<&mut Value> {
        match index_of(key) {
            Some(n) => self.numbered.as_mut()?.get_mut(&n).map(|(_, value)| value),
            None => self.place(key).map(|at| &mut self.entries[at].1),
        }
    }

    pub fn has(&self, key: &str) -> bool {
        self.get(key).is_some()
    }

    /// `object[key] = value`: a key that is there keeps its place.
    pub fn set(&mut self, key: &str, value: impl Into<Value>) {
        self.insert(key.to_owned(), value.into());
    }

    pub fn insert(&mut self, key: String, value: Value) {
        if let Some(n) = index_of(&key) {
            self.numbered.get_or_insert_default().insert(n, (key, value));
        } else if let Some(at) = self.place(&key) {
            self.entries[at].1 = value;
        } else {
            if let Some(places) = &mut self.places {
                places.insert(key.clone(), self.entries.len());
            }
            self.entries.push((key, value));
            if self.places.is_none() {
                self.index();
            }
        }
    }

    fn index(&mut self) {
        if self.entries.len() > FEW {
            self.places = Some(Box::new(self.entries.iter().enumerate().map(|(i, (k, _))| (k.clone(), i)).collect()));
        }
    }

    pub fn remove(&mut self, key: &str) -> Option<Value> {
        if let Some(n) = index_of(key) {
            return self.numbered.as_mut()?.remove(&n).map(|(_, value)| value);
        }
        let at = self.place(key)?;
        let (_, value) = self.entries.remove(at);
        self.places = None;
        self.index();
        Some(value)
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &Value)> {
        self.numbered.iter().flat_map(|all| all.values()).chain(&self.entries).map(|(k, v)| (k.as_str(), v))
    }

    pub fn into_entries(self) -> impl Iterator<Item = (String, Value)> {
        self.numbered.into_iter().flat_map(|all| all.into_values()).chain(self.entries)
    }

    pub fn len(&self) -> usize {
        self.numbered.as_ref().map_or(0, |all| all.len()) + self.entries.len()
    }
}

impl Value {
    pub fn get(&self, key: &str) -> Option<&Value> {
        self.obj()?.get(key)
    }

    pub fn obj(&self) -> Option<&Obj> {
        if let Value::Obj(o) = self { Some(o) } else { None }
    }

    pub fn str(&self) -> Option<&str> {
        if let Value::Str(s) = self { Some(s) } else { None }
    }

    pub fn num(&self) -> Option<f64> {
        if let Value::Num(n) = self { Some(*n) } else { None }
    }

    pub fn arr(&self) -> Option<&[Value]> {
        if let Value::Arr(a) = self { Some(a) } else { None }
    }

    /// `JSON.stringify(value)`
    pub fn text(&self) -> String {
        self.pretty(0)
    }

    /// `JSON.stringify(value, null, indent)`
    pub fn pretty(&self, indent: usize) -> String {
        let mut out = String::new();
        write(&mut out, self, indent, 0);
        out
    }
}

impl From<&str> for Value {
    fn from(text: &str) -> Self {
        Value::Str(text.to_owned())
    }
}
impl From<String> for Value {
    fn from(text: String) -> Self {
        Value::Str(text)
    }
}
impl From<bool> for Value {
    fn from(is: bool) -> Self {
        Value::Bool(is)
    }
}
impl From<f64> for Value {
    fn from(n: f64) -> Self {
        Value::Num(n)
    }
}
impl From<usize> for Value {
    fn from(n: usize) -> Self {
        Value::Num(n as f64)
    }
}
impl From<Obj> for Value {
    fn from(object: Obj) -> Self {
        Value::Obj(object)
    }
}
impl<T: Into<Value>> From<Vec<T>> for Value {
    fn from(list: Vec<T>) -> Self {
        Value::Arr(list.into_iter().map(Into::into).collect())
    }
}
impl<T: Into<Value>> From<Option<T>> for Value {
    fn from(value: Option<T>) -> Self {
        value.map_or(Value::Null, Into::into)
    }
}

/// An object with these keys: `object! { "id" => id, "name" => name }`.
#[macro_export]
macro_rules! object {
    ($($key:expr => $value:expr),* $(,)?) => {{
        #[allow(unused_mut)]
        let mut object = $crate::json::Obj::new();
        $(object.set($key, $value);)*
        object
    }};
}

// ---- Writing ----

pub fn write_string(out: &mut String, text: &str) {
    out.push('"');
    let (mut plain, mut whole) = (0, 0);
    for (at, c) in text.char_indices() {
        let short = match c {
            '"' => "\\\"",
            '\\' => "\\\\",
            '\n' => "\\n",
            '\r' => "\\r",
            '\t' => "\\t",
            '\u{8}' => "\\b",
            '\u{c}' => "\\f",
            _ if (c as u32) < 0x20 => "",
            _ if js::lone_unit(c).is_some() => {
                // Two halves that belong together are a character, and leave as one in `to_utf8`.
                if at < whole {
                    continue;
                }
                if js::is_pair(&text[at..]) {
                    whole = at + 2 * c.len_utf8();
                    continue;
                }
                ""
            }
            _ => continue,
        };
        out.push_str(&text[plain..at]);
        if short.is_empty() {
            let _ = write!(out, "\\u{:04x}", js::lone_unit(c).unwrap_or(c as u32));
        } else {
            out.push_str(short);
        }
        plain = at + c.len_utf8();
    }
    out.push_str(&text[plain..]);
    out.push('"');
}

fn write(out: &mut String, value: &Value, indent: usize, depth: usize) {
    let line = |out: &mut String, depth: usize| {
        if indent > 0 {
            out.push('\n');
            out.extend(std::iter::repeat_n(' ', indent * depth));
        }
    };
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(is) => out.push_str(if *is { "true" } else { "false" }),
        Value::Num(n) if n.is_finite() => out.push_str(&js::number(*n)),
        Value::Num(_) => out.push_str("null"),
        Value::Str(text) => write_string(out, text),
        Value::Arr(items) if items.is_empty() => out.push_str("[]"),
        Value::Arr(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                line(out, depth + 1);
                write(out, item, indent, depth + 1);
            }
            line(out, depth);
            out.push(']');
        }
        Value::Obj(object) if object.len() == 0 => out.push_str("{}"),
        Value::Obj(object) => {
            out.push('{');
            for (i, (key, item)) in object.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                line(out, depth + 1);
                write_string(out, key);
                out.push_str(if indent > 0 { ": " } else { ":" });
                write(out, item, indent, depth + 1);
            }
            line(out, depth);
            out.push('}');
        }
    }
}

// ---- Reading ----

#[derive(Debug)]
pub struct NotJson;

struct Reader<'a> {
    text: &'a str,
    at: usize,
}

/// `JSON.parse(text)`
pub fn parse(text: &str) -> Result<Value, NotJson> {
    let mut reader = Reader { text, at: 0 };
    let value = reader.value(0)?;
    reader.space();
    if reader.at == text.len() { Ok(value) } else { Err(NotJson) }
}

impl Reader<'_> {
    fn peek(&self) -> Option<u8> {
        self.text.as_bytes().get(self.at).copied()
    }

    fn space(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn take(&mut self, wanted: u8) -> Result<(), NotJson> {
        if self.peek() == Some(wanted) {
            self.at += 1;
            return Ok(());
        }
        Err(NotJson)
    }

    fn word(&mut self, word: &str, value: Value) -> Result<Value, NotJson> {
        if self.text[self.at..].starts_with(word) {
            self.at += word.len();
            return Ok(value);
        }
        Err(NotJson)
    }

    fn value(&mut self, depth: usize) -> Result<Value, NotJson> {
        if depth > MAX_DEPTH {
            return Err(NotJson);
        }
        self.space();
        match self.peek().ok_or(NotJson)? {
            b'{' => {
                self.at += 1;
                let mut object = Obj::new();
                self.space();
                if self.peek() == Some(b'}') {
                    self.at += 1;
                    return Ok(Value::Obj(object));
                }
                loop {
                    self.space();
                    let key = self.string()?;
                    self.space();
                    self.take(b':')?;
                    let value = self.value(depth + 1)?;
                    object.insert(key, value);
                    self.space();
                    if self.peek() == Some(b',') {
                        self.at += 1;
                        continue;
                    }
                    self.take(b'}')?;
                    return Ok(Value::Obj(object));
                }
            }
            b'[' => {
                self.at += 1;
                let mut items = Vec::new();
                self.space();
                if self.peek() == Some(b']') {
                    self.at += 1;
                    return Ok(Value::Arr(items));
                }
                loop {
                    items.push(self.value(depth + 1)?);
                    self.space();
                    if self.peek() == Some(b',') {
                        self.at += 1;
                        continue;
                    }
                    self.take(b']')?;
                    return Ok(Value::Arr(items));
                }
            }
            b'"' => self.string().map(Value::Str),
            b't' => self.word("true", Value::Bool(true)),
            b'f' => self.word("false", Value::Bool(false)),
            b'n' => self.word("null", Value::Null),
            _ => self.number(),
        }
    }

    fn digits(&mut self) -> Result<(), NotJson> {
        let from = self.at;
        while self.peek().is_some_and(|b| b.is_ascii_digit()) {
            self.at += 1;
        }
        if self.at > from { Ok(()) } else { Err(NotJson) }
    }

    fn number(&mut self) -> Result<Value, NotJson> {
        let from = self.at;
        if self.peek() == Some(b'-') {
            self.at += 1;
        }
        if self.peek() == Some(b'0') {
            self.at += 1;
        } else {
            self.digits()?;
        }
        if self.peek() == Some(b'.') {
            self.at += 1;
            self.digits()?;
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.at += 1;
            }
            self.digits()?;
        }
        self.text[from..self.at].parse().map(Value::Num).map_err(|_| NotJson)
    }

    fn escaped_unit(&mut self) -> Result<u32, NotJson> {
        let digits = self.text.as_bytes().get(self.at..self.at + 4).ok_or(NotJson)?;
        let mut unit = 0;
        for b in digits {
            unit = unit * 16 + (*b as char).to_digit(16).ok_or(NotJson)?;
        }
        self.at += 4;
        Ok(unit)
    }

    fn string(&mut self) -> Result<String, NotJson> {
        self.take(b'"')?;
        let mut out = String::new();
        loop {
            let from = self.at;
            while self.peek().is_some_and(|b| b != b'"' && b != b'\\' && b >= 0x20) {
                self.at += 1;
            }
            out.push_str(&self.text[from..self.at]);
            let stop = self.peek().ok_or(NotJson)?;
            self.at += 1;
            if stop == b'"' {
                return Ok(out);
            }
            if stop != b'\\' {
                return Err(NotJson);
            }
            let kind = self.peek().ok_or(NotJson)?;
            self.at += 1;
            js::push(
                &mut out,
                match kind {
                    b'"' | b'\\' | b'/' => kind as char,
                    b'b' => '\u{8}',
                    b'f' => '\u{c}',
                    b'n' => '\n',
                    b'r' => '\r',
                    b't' => '\t',
                    b'u' => {
                        let unit = self.escaped_unit()?;
                        let next = self.text.as_bytes().get(self.at..self.at + 2);
                        if (0xD800..0xDC00).contains(&unit) && next == Some(b"\\u") {
                            let back = self.at;
                            self.at += 2;
                            let low = self.escaped_unit()?;
                            if (0xDC00..0xE000).contains(&low) {
                                char::from_u32(0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00)).ok_or(NotJson)?
                            } else {
                                self.at = back;
                                out.push(js::lone(unit));
                                continue;
                            }
                        } else if (0xD800..0xE000).contains(&unit) {
                            out.push(js::lone(unit));
                            continue;
                        } else {
                            char::from_u32(unit).ok_or(NotJson)?
                        }
                    }
                    _ => return Err(NotJson),
                },
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn again(text: &str) -> String {
        parse(text).map(|v| v.text()).unwrap_or_else(|_| "not JSON".into())
    }

    #[test]
    fn keys_and_numbers_come_out_as_in_javascript() {
        assert_eq!(
            again(r#"{"b":1.0,"10":2,"a":-0,"2":[1e3,{}],"01":null,"b":3}"#),
            r#"{"2":[1000,{}],"10":2,"b":3,"a":0,"01":null}"#
        );
        assert_eq!(
            parse(r#"{"a":[],"b":{"c":[1,2]}}"#).unwrap().pretty(2),
            "{\n  \"a\": [],\n  \"b\": {\n    \"c\": [\n      1,\n      2\n    ]\n  }\n}"
        );
    }

    #[test]
    fn half_an_emoji_survives() {
        assert_eq!(again(r#""a\ud83d""#), r#""a\ud83d""#);
        assert_eq!(again(r#""\ud83d\ude00\uDE00\u0041\u001f\u2028\/""#), "\"😀\\ude00A\\u001f\u{2028}/\"");
    }

    #[test]
    fn what_is_not_json() {
        for text in [
            "",
            "{",
            "[1,]",
            "{\"a\":1,}",
            "01",
            "1.",
            "+1",
            "'a'",
            "\"\u{1}\"",
            "nul",
            "1 2",
            "\u{feff}1",
            "\"\\x\"",
            "\"\\u12\"",
            ".5",
            "-",
        ] {
            assert!(parse(text).is_err(), "{text}");
        }
        assert!(parse(&"[".repeat(5000)).is_err());
    }

    #[test]
    fn characters_of_the_area_that_stands_for_halves() {
        // As they come from a file or a request, and as escapes.
        for text in ["\"a\u{10f800}\u{10ffff}b\"", "\"a\\udbfe\\udc00\\udbff\\udfffb\""] {
            let value = parse(&js::keep(text.into())).unwrap();
            assert_eq!(js::length(value.str().unwrap()), 6);
            assert_eq!(js::to_utf8(&value.text()), "\"a\u{10f800}\u{10ffff}b\"");
            assert_eq!(js::to_utf8(value.str().unwrap()), "a\u{10f800}\u{10ffff}b");
        }
        // A half right after such a character.
        let value = parse(r#""\udbfe\udc00\udbfe\udbfe\udc00\udc00""#).unwrap();
        assert_eq!(js::to_utf8(&value.text()), "\"\u{10f800}\\udbfe\u{10f800}\\udc00\"");
        // Halves in the wrong order, and a cut character of that area.
        assert_eq!(again(r#""\udc00\udbfe""#), r#""\udc00\udbfe""#);
        let value = parse(&js::keep("\"\u{10f800}\"".into())).unwrap();
        assert_eq!(Value::from(js::slice_to(value.str().unwrap(), 1).into_owned()).text(), r#""\udbfe""#);
        // JSON inside a text, as the answers to Claude are.
        let inner = Value::from(Value::from(js::keep("\u{10ffff}".into())).text()).text();
        assert_eq!(js::to_utf8(&inner), "\"\\\"\u{10ffff}\\\"\"");
    }

    #[test]
    fn many_keys_that_are_numbers() {
        let keys: Vec<String> = (0..50_000).rev().map(|n| format!("\"{n}\":{n}")).collect();
        let started = std::time::Instant::now();
        let mut object = parse(&format!("{{\"b\":1,{},\"7\":true}}", keys.join(","))).unwrap();
        assert!(started.elapsed().as_secs() < 2, "{:?}", started.elapsed());
        let Value::Obj(object) = &mut object else { panic!() };
        assert_eq!(
            (object.len(), object.get("7"), object.get("49999")),
            (50_001, Some(&Value::Bool(true)), Some(&Value::Num(49_999.0)))
        );
        assert_eq!(object.iter().map(|(k, _)| k).take(3).collect::<Vec<_>>(), ["0", "1", "2"]);
        assert_eq!(object.iter().last().unwrap().0, "b");
        assert_eq!(object.remove("7"), Some(true.into()));
        assert!(!object.has("7") && !object.has("07"));
    }

    #[test]
    fn many_keys() {
        let mut object = Obj::new();
        for i in 0..200 {
            object.set(&format!("k{i}"), i as f64);
        }
        object.set("7", true);
        assert_eq!(object.iter().next().unwrap().0, "7");
        assert_eq!(object.get("k150"), Some(&Value::Num(150.0)));
        object.remove("k0");
        assert_eq!((object.len(), object.get("k199")), (200, Some(&Value::Num(199.0))));
    }
}
