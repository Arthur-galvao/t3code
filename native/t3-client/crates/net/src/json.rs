//! The JSON value model, a thin wrapper over `serde_json`.
//!
//! The wrapper keeps the public type (`t3_native_net::Value`) and its helpers
//! stable for the UI while serde_json does the parsing and printing. With the
//! `arbitrary_precision` and `preserve_order` features, object key order and
//! number tokens survive a round trip exactly, so unknown fields and big ids
//! are never re-formatted. serde_json's own recursion limit (128) bounds the
//! parser stack.

use std::fmt;

/// Maximum nesting accepted by [`parse_with_depth`] unless the caller says
/// otherwise (serde_json itself refuses deeper input than 128).
pub const DEFAULT_MAX_DEPTH: usize = 128;

/// A JSON value.
///
/// `#[repr(transparent)]` lets references to the inner serde_json value be
/// viewed as references to this wrapper, so `get`/`as_array` can hand out
/// borrows instead of copies.
#[repr(transparent)]
#[derive(Clone, Debug, PartialEq)]
pub struct Value(serde_json::Value);

fn value_ref(inner: &serde_json::Value) -> &Value {
    // SAFETY: `Value` is `#[repr(transparent)]` over `serde_json::Value`.
    unsafe { &*(inner as *const serde_json::Value as *const Value) }
}

impl Value {
    #[allow(non_upper_case_globals)]
    pub const Null: Value = Value(serde_json::Value::Null);

    #[allow(non_snake_case)]
    pub fn Bool(value: bool) -> Value {
        Value(serde_json::Value::Bool(value))
    }

    /// Kept as a function so call sites read like the old enum variant.
    #[allow(non_snake_case)]
    pub fn String(value: String) -> Value {
        Value(serde_json::Value::String(value))
    }

    /// Kept as a function so call sites read like the old enum variant.
    #[allow(non_snake_case)]
    pub fn Array(items: Vec<Value>) -> Value {
        Value(serde_json::Value::Array(
            items.into_iter().map(|item| item.0).collect(),
        ))
    }

    /// Kept as a function so call sites read like the old enum variant.
    #[allow(non_snake_case)]
    pub fn Object(object: Object) -> Value {
        Value(serde_json::Value::Object(object.0))
    }

    /// A number from its exact wire token, e.g. `42`.
    pub fn number(token: &str) -> Value {
        serde_json::from_str::<serde_json::Value>(token)
            .map(Value)
            .unwrap_or_else(|_| Value(serde_json::Value::String(token.to_string())))
    }

    pub fn object(entries: impl IntoIterator<Item = (&'static str, Value)>) -> Value {
        Value::object_owned(
            entries
                .into_iter()
                .map(|(key, value)| (key.to_string(), value)),
        )
    }

    /// Like [`Value::object`] with owned keys (question ids, for example).
    pub fn object_owned(entries: impl IntoIterator<Item = (String, Value)>) -> Value {
        let mut map = Object::new();
        for (key, value) in entries {
            map.insert(key, value);
        }
        Value::Object(map)
    }

    pub fn as_str(&self) -> Option<&str> {
        self.0.as_str()
    }

    pub fn as_bool(&self) -> Option<bool> {
        self.0.as_bool()
    }

    pub fn as_u64(&self) -> Option<u64> {
        self.0.as_u64()
    }

    pub fn as_i64(&self) -> Option<i64> {
        self.0.as_i64()
    }

    pub fn as_f64(&self) -> Option<f64> {
        self.0.as_f64()
    }

    pub fn as_array(&self) -> Option<&[Value]> {
        self.0.as_array().map(|items| {
            // SAFETY: `Value` is `#[repr(transparent)]` over `serde_json::Value`.
            unsafe { std::slice::from_raw_parts(items.as_ptr().cast::<Value>(), items.len()) }
        })
    }

    pub fn as_object(&self) -> Option<&Object> {
        self.0.as_object().map(|map| {
            // SAFETY: `Object` is `#[repr(transparent)]` over serde_json's map.
            unsafe { &*(map as *const serde_json::Map<String, serde_json::Value> as *const Object) }
        })
    }

    pub fn get(&self, key: &str) -> Option<&Value> {
        self.0.get(key).map(value_ref)
    }

    pub fn is_null(&self) -> bool {
        self.0.is_null()
    }

    pub fn write_to(&self, out: &mut String) {
        out.push_str(&self.to_string());
    }
}

/// Compact single-line JSON, the form used on the wire.
impl fmt::Display for Value {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match serde_json::to_string(&self.0) {
            Ok(text) => f.write_str(&text),
            Err(_) => f.write_str("null"),
        }
    }
}

impl From<&str> for Value {
    fn from(value: &str) -> Self {
        Value(serde_json::Value::String(value.to_string()))
    }
}

impl From<String> for Value {
    fn from(value: String) -> Self {
        Value(serde_json::Value::String(value))
    }
}

impl From<u64> for Value {
    fn from(value: u64) -> Self {
        Value(serde_json::Value::Number(value.into()))
    }
}

impl From<bool> for Value {
    fn from(value: bool) -> Self {
        Value(serde_json::Value::Bool(value))
    }
}

/// A JSON object that remembers insertion (document) order.
#[repr(transparent)]
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Object(serde_json::Map<String, serde_json::Value>);

fn entry_ref(entry: &serde_json::Value) -> &Value {
    value_ref(entry)
}

impl Object {
    pub fn new() -> Self {
        Object(serde_json::Map::new())
    }

    pub fn get(&self, key: &str) -> Option<&Value> {
        self.0.get(key).map(entry_ref)
    }

    pub fn insert(&mut self, key: impl Into<String>, value: Value) -> Option<Value> {
        self.0.insert(key.into(), value.0).map(Value)
    }

    pub fn remove(&mut self, key: &str) -> Option<Value> {
        self.0.remove(key).map(Value)
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &Value)> {
        self.0
            .iter()
            .map(|(key, value)| (key.as_str(), entry_ref(value)))
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl FromIterator<(String, Value)> for Object {
    fn from_iter<T: IntoIterator<Item = (String, Value)>>(iter: T) -> Self {
        let mut object = Object::new();
        for (key, value) in iter {
            object.insert(key, value);
        }
        object
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParseError {
    pub message: &'static str,
    pub offset: usize,
}

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "invalid JSON at byte {}: {}", self.offset, self.message)
    }
}

impl std::error::Error for ParseError {}

impl From<serde_json::Error> for ParseError {
    fn from(error: serde_json::Error) -> Self {
        ParseError {
            message: if error.to_string().contains("recursion limit") {
                "nesting too deep"
            } else {
                "invalid JSON"
            },
            offset: error.column(),
        }
    }
}

pub fn parse(input: &str) -> Result<Value, ParseError> {
    parse_with_depth(input, DEFAULT_MAX_DEPTH)
}

/// Parses `input`, refusing values nested deeper than `max_depth`. Depths above
/// 128 are still refused by serde_json's own limit.
pub fn parse_with_depth(input: &str, max_depth: usize) -> Result<Value, ParseError> {
    let value: serde_json::Value = serde_json::from_str(input)?;
    let value = Value(value);
    if max_depth < DEFAULT_MAX_DEPTH && depth(&value) > max_depth {
        return Err(ParseError {
            message: "nesting too deep",
            offset: 0,
        });
    }
    Ok(value)
}

fn depth(value: &Value) -> usize {
    match &value.0 {
        serde_json::Value::Array(items) => {
            1 + items
                .iter()
                .map(|item| depth(value_ref(item)))
                .max()
                .unwrap_or(0)
        }
        serde_json::Value::Object(map) => {
            1 + map
                .values()
                .map(|item| depth(value_ref(item)))
                .max()
                .unwrap_or(0)
        }
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_every_fixture() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures");
        let mut checked = 0;
        let mut entries: Vec<_> = std::fs::read_dir(&dir)
            .expect("fixtures directory")
            .map(|entry| entry.expect("entry").path())
            .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
            .collect();
        entries.sort();
        for path in entries {
            let text = std::fs::read_to_string(&path).expect("read fixture");
            let value = parse(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
            let again = parse(&value.to_string()).expect("re-parse");
            assert_eq!(value, again, "round trip changed {}", path.display());
            checked += 1;
        }
        assert!(
            checked >= 13,
            "expected the whole fixture set, got {checked}"
        );
    }

    #[test]
    fn preserves_number_tokens_and_key_order() {
        let text = r#"{"z":1,"a":[1.50,9007199254740993,-0,1e3]}"#;
        let value = parse(text).expect("parse");
        // serde_json keeps the digits exactly (no float rounding) and only
        // normalises an exponent to `e+3`; key order is untouched.
        assert_eq!(
            value.to_string(),
            r#"{"z":1,"a":[1.50,9007199254740993,-0,1e+3]}"#
        );
        assert_eq!(
            value.get("a").expect("a").as_array().expect("array")[1].as_u64(),
            Some(9007199254740993)
        );
    }

    #[test]
    fn decodes_surrogates_and_escapes() {
        let value = parse(r#""\ud83d\ude00 \n \u00e9""#).expect("parse");
        assert_eq!(value.as_str(), Some("\u{1f600} \n é"));
    }

    #[test]
    fn rejects_garbage_without_panicking() {
        for text in [
            "",
            "{",
            "[1,]",
            "{\"a\":}",
            "tru",
            "01",
            "\"\\q\"",
            "1 2",
            "{\"a\" 1}",
        ] {
            assert!(parse(text).is_err(), "{text:?} should not parse");
        }
    }

    #[test]
    fn enforces_the_depth_limit() {
        let deep = "[".repeat(200) + &"]".repeat(200);
        let error = parse(&deep).expect_err("too deep");
        assert_eq!(error.message, "nesting too deep");
        let shallow = "[".repeat(10) + &"]".repeat(10);
        assert!(parse(&shallow).is_ok());
        // A caller's tighter limit is honoured too.
        assert!(parse_with_depth(&shallow, 3).is_err());
    }

    #[test]
    fn keeps_unknown_fields_and_typed_access() {
        let value = parse(r#"{"id":"thread:1","sequence":7,"extra":{"nested":[true,null]}}"#)
            .expect("parse");
        assert_eq!(value.get("id").and_then(|id| id.as_str()), Some("thread:1"));
        assert_eq!(value.get("sequence").and_then(|s| s.as_u64()), Some(7));
        assert_eq!(
            value
                .get("extra")
                .expect("extra")
                .get("nested")
                .expect("nested"),
            &parse("[true,null]").expect("array")
        );
        assert!(value.get("missing").is_none());
        let object = value.as_object().expect("object");
        assert_eq!(object.len(), 3);
        let keys: Vec<&str> = object.iter().map(|(key, _)| key).collect();
        assert_eq!(keys, ["id", "sequence", "extra"], "order is preserved");
    }

    #[test]
    fn builds_values_with_the_old_variant_names() {
        let object = Object::from_iter([
            ("a".to_string(), Value::from(1u64)),
            ("b".to_string(), Value::Bool(true)),
        ]);
        let value = Value::Object(object);
        assert_eq!(value.to_string(), r#"{"a":1,"b":true}"#);
        assert_eq!(Value::Array(vec![Value::Null]).to_string(), "[null]");
    }
}
