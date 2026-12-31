//! Checks what comes in, as the Node core does with zod: the same trimming, the same values let through, and the same
//! words when something is wrong, since Claude and the window show them.

use crate::js;
use crate::json::{Obj, Value};
use crate::object;

pub enum Schema {
    Text(Vec<Check>),
    Number(Vec<Check>),
    /// One of these values, and nothing else.
    Only(Vec<Value>),
    /// The first of these that fits.
    Either(Vec<Schema>),
    Optional(Box<Schema>),
    Nullable(Box<Schema>),
    /// Unknown keys are dropped.
    Object(Vec<(&'static str, Schema)>),
    /// Any object, with any values.
    Record,
    /// An object that keeps its unknown keys.
    Loose(Vec<(&'static str, Schema)>),
    /// An object where an unknown key is an error.
    Strict(Vec<(&'static str, Schema)>),
    /// Any object or list.
    Thing,
    Bool,
    List(Box<Schema>),
    Any,
}

pub enum Check {
    Trim,
    Shortest(usize),
    Longest(usize),
    AtLeast(f64),
    AtMost(f64),
    Above(f64),
    /// A whole number.
    Whole,
    /// `Math.round`, once everything else is right.
    Round,
}

#[derive(Clone, Debug)]
pub struct Issue {
    pub path: Vec<Value>,
    pub message: String,
    /// The rest of what zod says about it, in its order, without path and message.
    about: Obj,
    /// The value is of the right kind, only outside its limits.
    goes_on: bool,
}

/// What came out, `None` being JavaScript's undefined, and what is wrong.
struct Checked {
    value: Option<Value>,
    issues: Vec<Issue>,
}

fn kind(value: Option<&Value>) -> &'static str {
    match value {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Num(_)) => "number",
        Some(Value::Str(_)) => "string",
        Some(Value::Arr(_)) => "array",
        Some(Value::Obj(_)) => "object",
    }
}

fn issue(about: Obj, message: String, goes_on: bool) -> Issue {
    Issue { path: vec![], message, about, goes_on }
}

fn wrong_kind(expected: &str, value: Option<&Value>) -> Issue {
    issue(
        object! { "expected" => expected, "code" => "invalid_type" },
        format!("Invalid input: expected {expected}, received {}", kind(value)),
        false,
    )
}

/// A limit on a length or a number; `small` says on which side.
fn limit(origin: &str, small: bool, bound: f64, inclusive: bool) -> Issue {
    let (code, name, word) = if small { ("too_small", "minimum", "small") } else { ("too_big", "maximum", "big") };
    let sign = match (small, inclusive) {
        (true, true) => ">=",
        (true, false) => ">",
        (false, true) => "<=",
        (false, false) => "<",
    };
    let bound_text = js::number(bound);
    let expected = match origin {
        "string" => format!("to have {sign}{bound_text} characters"),
        "array" => format!("to have {sign}{bound_text} items"),
        _ => format!("to be {sign}{bound_text}"),
    };
    issue(
        object! { "origin" => origin, "code" => code, name => bound, "inclusive" => inclusive },
        format!("Too {word}: expected {origin} {expected}"),
        true,
    )
}

const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

fn unsafe_whole(n: f64) -> Issue {
    let (code, name, message) = if n > 0.0 {
        ("too_big", "maximum", format!("Too big: expected int to be <={MAX_SAFE}"))
    } else {
        ("too_small", "minimum", format!("Too small: expected int to be >=-{MAX_SAFE}"))
    };
    let bound = if n > 0.0 { MAX_SAFE } else { -MAX_SAFE };
    let note = "Integers must be within the safe integer range.";
    issue(object! { "code" => code, name => bound, "note" => note, "origin" => "int", "inclusive" => true }, message, true)
}

fn quoted(value: &Value) -> String {
    if let Value::Str(s) = value { format!("\"{s}\"") } else { value.text() }
}

/// A length, for the checks that zod also makes on what is not a text but has one.
fn length_of(value: &Value) -> Option<(f64, &'static str)> {
    match value {
        // Counted in characters, not in UTF-16 units.
        Value::Str(s) => Some((js::count(s) as f64, "string")),
        Value::Arr(a) => Some((a.len() as f64, "array")),
        Value::Obj(o) => o.get("length").map(|l| (l.num().unwrap_or(f64::NAN), "unknown")),
        _ => None,
    }
}

fn run_checks(checks: &[Check], checked: &mut Checked) {
    let mut stopped = checked.issues.iter().any(|i| !i.goes_on);
    for check in checks {
        // Lengths are checked even on a value of the wrong kind, when it has one.
        if let Check::Shortest(bound) | Check::Longest(bound) = check {
            let Some((length, origin)) = checked.value.as_ref().and_then(length_of) else { continue };
            let (small, bound) = (matches!(check, Check::Shortest(_)), *bound as f64);
            let fits = if small { length >= bound } else { length <= bound };
            if !fits {
                checked.issues.push(limit(origin, small, bound, true));
            }
            continue;
        }
        if stopped {
            continue;
        }
        let found = match (check, &mut checked.value) {
            (Check::Trim, Some(Value::Str(text))) => {
                *text = js::trim(text).to_owned();
                None
            }
            (Check::Whole, Some(Value::Num(n))) if n.fract() != 0.0 => {
                let about = object! { "expected" => "int", "format" => "safeint", "code" => "invalid_type" };
                Some(issue(about, "Invalid input: expected int, received number".into(), false))
            }
            (Check::Whole, Some(Value::Num(n))) if n.abs() > MAX_SAFE => Some(unsafe_whole(*n)),
            (Check::AtLeast(bound), Some(Value::Num(n))) if *n < *bound => Some(limit("number", true, *bound, true)),
            (Check::Above(bound), Some(Value::Num(n))) if *n <= *bound => Some(limit("number", true, *bound, false)),
            (Check::AtMost(bound), Some(Value::Num(n))) if *n > *bound => Some(limit("number", false, *bound, true)),
            (Check::Round, Some(Value::Num(n))) => {
                if checked.issues.is_empty() {
                    *n = js::round(*n);
                }
                None
            }
            _ => None,
        };
        if let Some(found) = found {
            stopped = stopped || !found.goes_on;
            checked.issues.push(found);
        }
    }
}

fn fine(value: Option<Value>) -> Checked {
    Checked { value, issues: vec![] }
}

fn bad(value: Option<Value>, issue: Issue) -> Checked {
    Checked { value, issues: vec![issue] }
}

fn check_object(shape: &[(&'static str, Schema)], input: Obj, others: impl FnOnce(&mut Obj, Obj, &mut Vec<Issue>)) -> Checked {
    let (mut out, mut issues, mut input) = (Obj::new(), vec![], input);
    for (key, schema) in shape {
        let given = input.remove(key);
        let there = given.is_some();
        if !there && matches!(schema, Schema::Optional(_)) {
            continue;
        }
        let checked = schema.run(given);
        issues.extend(checked.issues.into_iter().map(|mut i| {
            i.path.insert(0, Value::from(*key));
            i
        }));
        if let Some(value) = checked.value {
            out.set(key, value);
        }
    }
    others(&mut out, input, &mut issues);
    Checked { value: Some(Value::Obj(out)), issues }
}

impl Schema {
    pub fn optional(self) -> Schema {
        Schema::Optional(Box::new(self))
    }

    pub fn nullable(self) -> Schema {
        Schema::Nullable(Box::new(self))
    }

    /// Whether `parse` would find nothing wrong, without a copy of what may be large.
    pub fn fits(&self, input: Option<&Value>) -> bool {
        match (self, input) {
            (Schema::Optional(_), None) | (Schema::Nullable(_), Some(Value::Null)) | (Schema::Any, _) => true,
            (Schema::Optional(inner) | Schema::Nullable(inner), _) => inner.fits(input),
            (Schema::Either(options), _) => options.iter().any(|option| option.fits(input)),
            (Schema::Only(values), Some(value)) => values.contains(value),
            (Schema::Text(checks), Some(Value::Str(_))) if checks.is_empty() => true,
            (Schema::Bool, Some(Value::Bool(_))) | (Schema::Record, Some(Value::Obj(_))) => true,
            (Schema::Thing, Some(Value::Obj(_) | Value::Arr(_))) => true,
            (Schema::List(one), Some(Value::Arr(items))) => items.iter().all(|item| one.fits(Some(item))),
            (Schema::Object(shape) | Schema::Loose(shape) | Schema::Strict(shape), Some(Value::Obj(object))) => {
                let known = || object.iter().all(|(key, _)| shape.iter().any(|(name, _)| *name == key));
                shape.iter().all(|(key, schema)| schema.fits(object.get(key))) && (!matches!(self, Schema::Strict(_)) || known())
            }
            (Schema::Text(_), Some(Value::Str(_))) | (Schema::Number(_), Some(Value::Num(_))) => {
                self.run(input.cloned()).issues.is_empty()
            }
            _ => false,
        }
    }

    fn run(&self, input: Option<Value>) -> Checked {
        match self {
            Schema::Any => fine(input),
            Schema::Text(checks) => {
                let mut checked = match input {
                    Some(Value::Str(_)) => fine(input),
                    _ => {
                        let issue = wrong_kind("string", input.as_ref());
                        bad(input, issue)
                    }
                };
                run_checks(checks, &mut checked);
                checked
            }
            Schema::Number(checks) => {
                let mut checked = match input {
                    Some(Value::Num(n)) if n.is_finite() => fine(input),
                    // JSON has no infinity, but 1e999 is read as one.
                    Some(Value::Num(n)) => {
                        let mut issue = wrong_kind("number", None);
                        issue.message = format!("Invalid input: expected number, received {}", js::number(n));
                        issue.about.set("received", js::number(n));
                        bad(input, issue)
                    }
                    _ => {
                        let issue = wrong_kind("number", input.as_ref());
                        bad(input, issue)
                    }
                };
                run_checks(checks, &mut checked);
                checked
            }
            Schema::Bool => match input {
                Some(Value::Bool(_)) => fine(input),
                _ => {
                    let issue = wrong_kind("boolean", input.as_ref());
                    bad(input, issue)
                }
            },
            Schema::Only(values) => {
                if input.as_ref().is_some_and(|v| values.contains(v)) {
                    return fine(input);
                }
                let list = values.iter().map(quoted).collect::<Vec<_>>().join("|");
                let message = if values.len() == 1 {
                    format!("Invalid input: expected {list}")
                } else {
                    format!("Invalid option: expected one of {list}")
                };
                bad(input, issue(object! { "code" => "invalid_value", "values" => values.clone() }, message, false))
            }
            Schema::Either(options) => {
                let mut tried = vec![];
                for option in options {
                    let checked = option.run(input.clone());
                    if checked.issues.is_empty() {
                        return checked;
                    }
                    tried.push(checked);
                }
                // When only one of them has the right kind of value, what it says is the most use.
                let right = |c: &Checked| c.issues.iter().all(|i| i.goes_on);
                if tried.iter().filter(|c| right(c)).count() == 1
                    && let Some(at) = tried.iter().position(right)
                {
                    return tried.swap_remove(at);
                }
                let errors: Vec<Value> = tried.iter().map(|c| Value::Arr(c.issues.iter().map(Issue::json).collect())).collect();
                bad(input, issue(object! { "code" => "invalid_union", "errors" => errors }, "Invalid input".into(), false))
            }
            Schema::Optional(inner) => {
                if input.is_none() {
                    fine(None)
                } else {
                    inner.run(input)
                }
            }
            Schema::Nullable(inner) => {
                if input == Some(Value::Null) {
                    fine(input)
                } else {
                    inner.run(input)
                }
            }
            Schema::Object(shape) | Schema::Loose(shape) | Schema::Strict(shape) => match input {
                Some(Value::Obj(input)) => check_object(shape, input, |out, rest, issues| match self {
                    Schema::Loose(_) => rest.into_entries().filter(|(k, _)| k != "__proto__").for_each(|(k, v)| out.insert(k, v)),
                    Schema::Strict(_) if rest.len() > 0 => {
                        let keys: Vec<String> = rest.iter().map(|(k, _)| k.to_owned()).collect();
                        let list = keys.iter().map(|k| format!("\"{k}\"")).collect::<Vec<_>>().join(", ");
                        let message = format!("Unrecognized key{}: {list}", if keys.len() > 1 { "s" } else { "" });
                        issues.push(issue(object! { "code" => "unrecognized_keys", "keys" => keys }, message, true));
                    }
                    _ => {}
                }),
                _ => {
                    let issue = wrong_kind("object", input.as_ref());
                    bad(input, issue)
                }
            },
            Schema::Record => match input {
                Some(Value::Obj(mut o)) => {
                    o.remove("__proto__");
                    fine(Some(Value::Obj(o)))
                }
                _ => {
                    let issue = wrong_kind("record", input.as_ref());
                    bad(input, issue)
                }
            },
            Schema::Thing => match input {
                Some(Value::Obj(_) | Value::Arr(_)) => fine(input),
                _ => bad(input, issue(object! { "code" => "custom" }, "Invalid input".into(), false)),
            },
            Schema::List(inner) => match input {
                Some(Value::Arr(items)) => {
                    let (mut out, mut issues) = (vec![], vec![]);
                    for (at, item) in items.into_iter().enumerate() {
                        let checked = inner.run(Some(item));
                        issues.extend(checked.issues.into_iter().map(|mut i| {
                            i.path.insert(0, Value::from(at));
                            i
                        }));
                        out.extend(checked.value);
                    }
                    Checked { value: Some(Value::Arr(out)), issues }
                }
                _ => {
                    let issue = wrong_kind("array", input.as_ref());
                    bad(input, issue)
                }
            },
        }
    }

    /// The value as it should be, or everything that is wrong with it.
    pub fn parse(&self, input: Option<Value>) -> Result<Value, Vec<Issue>> {
        let checked = self.run(input);
        if checked.issues.is_empty() { Ok(checked.value.unwrap_or(Value::Null)) } else { Err(checked.issues) }
    }
}

fn step(value: &Value) -> String {
    value.str().map_or_else(|| value.text(), str::to_owned)
}

impl Issue {
    fn json(&self) -> Value {
        let mut out = self.about.clone();
        out.set("path", Value::Arr(self.path.clone()));
        out.set("message", self.message.as_str());
        Value::Obj(out)
    }
}

/// What the API says: "name: Too small…; x: …"
pub fn describe(issues: &[Issue]) -> String {
    let one = |i: &Issue| {
        let path = i.path.iter().map(step).collect::<Vec<_>>().join(".");
        if path.is_empty() { i.message.clone() } else { format!("{path}: {}", i.message) }
    };
    issues.iter().map(one).collect::<Vec<_>>().join("; ")
}

/// What an MCP tool says: "Too small… at name", one on a line.
pub fn describe_for_tool(issues: &[Issue]) -> String {
    let one = |i: &Issue| {
        let path = i.path.iter().enumerate().fold(String::new(), |path, (n, s)| match s {
            Value::Num(_) if n > 0 => format!("{path}[{}]", step(s)),
            _ if n > 0 => format!("{path}.{}", step(s)),
            _ => step(s),
        });
        if path.is_empty() { i.message.clone() } else { format!("{} at {path}", i.message) }
    };
    issues.iter().map(one).collect::<Vec<_>>().join("\n")
}

/// `String(error)` of a zod error: the issues as JSON.
pub fn as_json(issues: &[Issue]) -> String {
    Value::Arr(issues.iter().map(Issue::json).collect()).pretty(2)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json;

    fn say(schema: Schema, text: &str) -> String {
        let (schema, value) = (Schema::Object(vec![("v", schema)]), json::parse(text).ok());
        let fits = schema.fits(value.as_ref());
        let parsed = schema.parse(value);
        assert_eq!(fits, parsed.is_ok(), "{text}");
        match parsed {
            Ok(value) => value.text(),
            Err(issues) => describe(&issues),
        }
    }

    /// The words are zod's own, taken from zod 4.6.7.
    #[test]
    fn says_what_zod_says() {
        let name = || Schema::Text(vec![Check::Trim, Check::Shortest(1), Check::Longest(3)]);
        assert_eq!(say(name(), "{}"), "v: Invalid input: expected string, received undefined");
        assert_eq!(say(name(), r#"{"v":" "}"#), "v: Too small: expected string to have >=1 characters");
        assert_eq!(say(name(), r#"{"v":"abcd "}"#), "v: Too big: expected string to have <=3 characters");
        assert_eq!(say(name(), r#"{"v":"😀😀 ","x":1}"#), r#"{"v":"😀😀"}"#);
        assert_eq!(
            say(name(), r#"{"v":[]}"#),
            "v: Invalid input: expected string, received array; v: Too small: expected array to have >=1 items"
        );
        assert_eq!(say(name(), "[]"), "Invalid input: expected object, received array");

        let place = || Schema::Number(vec![Check::AtLeast(-10.0), Check::AtMost(10.0), Check::Round]).optional();
        assert_eq!([r#"{"v":-1.5}"#, r#"{"v":-0.5}"#, "{}"].map(|t| say(place(), t)), [r#"{"v":-1}"#, r#"{"v":0}"#, "{}"]);
        assert_eq!(say(place(), r#"{"v":11}"#), "v: Too big: expected number to be <=10");

        let wide = || Schema::Number(vec![Check::Whole, Check::AtLeast(240.0), Check::AtMost(10_000.0)]);
        assert_eq!(say(wide(), r#"{"v":1.5}"#), "v: Invalid input: expected int, received number");
        assert_eq!(
            say(wide(), r#"{"v":1e20}"#),
            "v: Too big: expected int to be <=9007199254740991; v: Too big: expected number to be <=10000"
        );

        let version =
            || Schema::Either(vec![Schema::Only(vec!["draft".into()]), Schema::Number(vec![Check::Whole, Check::Above(0.0)])]);
        assert_eq!(say(version(), r#"{"v":0}"#), "v: Too small: expected number to be >0");
        assert_eq!(say(version(), r#"{"v":"x"}"#), "v: Invalid input");
        assert_eq!(
            say(Schema::Only(vec!["open".into(), "resolved".into()]), r#"{"v":1}"#),
            r#"v: Invalid option: expected one of "open"|"resolved""#
        );
        assert_eq!(say(Schema::Only(vec![false.into()]), r#"{"v":true}"#), "v: Invalid input: expected false");
    }
}
