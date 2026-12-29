//! Compares the types in `model` with the catalog schema. The file is a copy of
//! `schema/catalog-v1.schema.json` in the binaries repository.
//!
//! The test makes a catalog from the schema, reads it into the types and writes
//! it again. A field that only one side knows is then missing on the other side.

use serde_json::{Map, Value, json};
use webstack_catalog::model::{Catalog, SCHEMA};

const TEXT: &str = include_str!("../../../schema/catalog-v1.schema.json");

/// Fields that the types do not write back.
const NOT_WRITTEN: [&str; 3] = [
    // The app always starts the installer with administrator rights.
    "sysdeps[0].install.admin",
    // Only the companion uses these two lists.
    "packages[0].lines[0].builds[0].artifacts[0].exclude",
    "packages[0].lines[0].builds[0].artifacts[0].relocate",
];

/// A value that agrees with the types of the schema, but not with its patterns.
/// `all`: with the optional fields, otherwise only with the required ones.
fn sample(schema: &Value, root: &Value, all: bool) -> Value {
    if let Some(name) = schema["$ref"].as_str() {
        let name = name.strip_prefix("#/$defs/").expect("a local $ref");
        return sample(&root["$defs"][name], root, all);
    }
    if let Some(values) = schema["enum"].as_array() {
        return values[0].clone();
    }
    // A list of types, for example ["string", "null"], starts with the usual one.
    let kind = schema["type"].as_str().or(schema["type"][0].as_str());
    match kind.expect("a type") {
        "string" => json!("text"),
        "integer" => json!(1),
        "boolean" => json!(true),
        "array" => json!([sample(&schema["items"], root, all)]),
        "object" => {
            let empty = Map::new();
            let required = |name: &String| {
                let list = schema["required"].as_array();
                list.is_some_and(|l| l.iter().any(|r| r == name))
            };
            let properties = schema["properties"].as_object().unwrap_or(&empty);
            properties
                .iter()
                .filter(|(name, _)| all || required(name))
                .map(|(name, part)| (name.clone(), sample(part, root, all)))
                .collect::<Map<_, _>>()
                .into()
        }
        other => panic!("the test does not know the type {other}"),
    }
}

/// The places where two values are different.
fn differences(schema: &Value, types: &Value, place: &str, found: &mut Vec<String>) {
    match (schema, types) {
        (Value::Object(a), Value::Object(b)) => {
            let dot = if place.is_empty() { "" } else { "." };
            for name in a.keys().chain(b.keys().filter(|k| !a.contains_key(*k))) {
                let place = format!("{place}{dot}{name}");
                match (a.get(name), b.get(name)) {
                    (Some(a), Some(b)) => differences(a, b, &place, found),
                    (Some(_), None) => found.push(format!("{place}: not in the types")),
                    _ => found.push(format!("{place}: not in the schema")),
                }
            }
        }
        (Value::Array(a), Value::Array(b)) if a.len() == b.len() => {
            for (i, (a, b)) in a.iter().zip(b).enumerate() {
                differences(a, b, &format!("{place}[{i}]"), found);
            }
        }
        _ if schema != types => found.push(format!("{place}: {schema} became {types}")),
        _ => {}
    }
}

#[test]
fn types_have_the_fields_of_the_schema() {
    let schema: Value = serde_json::from_str(TEXT).unwrap();
    let full = sample(&schema, &schema, true);
    let catalog: Catalog = serde_json::from_value(full.clone()).unwrap();
    let mut found = Vec::new();
    differences(&full, &json!(catalog), "", &mut found);
    let mut expected = NOT_WRITTEN.map(|place| format!("{place}: not in the types"));
    found.sort();
    expected.sort();
    assert_eq!(found, expected);

    let artifact = &catalog.packages[0].lines[0].builds[0].artifacts[0];
    assert_eq!(artifact.exclude.len(), 1);
    assert_eq!(artifact.relocate.len(), 1);
}

#[test]
fn optional_fields_are_optional() {
    let schema: Value = serde_json::from_str(TEXT).unwrap();
    // Add the optional parts that have required fields of their own.
    let mut catalog = sample(&schema, &schema, false);
    for name in ["app", "sysdeps"] {
        catalog[name] = sample(&schema["properties"][name], &schema, false);
    }
    let mut line = sample(&schema["$defs"]["line"], &schema, false);
    line["builds"] = json!([sample(&schema["$defs"]["build"], &schema, false)]);
    catalog["packages"][0]["lines"] = json!([line]);
    serde_json::from_value::<Catalog>(catalog).unwrap();
}

#[test]
fn values_of_the_schema_are_known() {
    use webstack_catalog::model::{Format, RelocateMode};
    let schema: Value = serde_json::from_str(TEXT).unwrap();
    assert_eq!(schema["properties"]["schema"]["enum"], json!([SCHEMA]));

    let artifact = &schema["$defs"]["artifact"]["properties"];
    for value in artifact["format"]["enum"].as_array().unwrap() {
        let format: Format = serde_json::from_value(value.clone()).unwrap();
        assert_ne!(format, Format::Unknown, "{value}");
    }
    let modes = &artifact["relocate"]["items"]["properties"]["mode"]["enum"];
    for value in modes.as_array().unwrap() {
        serde_json::from_value::<RelocateMode>(value.clone()).unwrap();
    }
}
