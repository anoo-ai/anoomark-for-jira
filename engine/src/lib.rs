//! AnooMark engine for WebAssembly hosts with no bindings generator.
//!
//! ABI: the host calls `am_alloc(len)`, writes UTF-8 JSON there and calls
//! `am_call(op, ptr, len)`. The result is a pointer to a buffer whose first
//! 4 bytes are the little-endian length of the UTF-8 JSON that follows; the
//! host frees it with `am_free(ptr, len + 4)`.
//! Ops: 1 preview, 2 check, 3 compile, 4 import, 5 gs1.
use serde_json::{json, Map, Value};

#[no_mangle]
pub extern "C" fn am_alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len.max(1));
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

/// # Safety
/// `ptr` must come from `am_alloc` or `am_call` with capacity `len`.
#[no_mangle]
pub unsafe extern "C" fn am_free(ptr: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
}

/// # Safety
/// `ptr`/`len` must describe a buffer from `am_alloc` holding UTF-8 JSON.
#[no_mangle]
pub unsafe extern "C" fn am_call(op: u32, ptr: *const u8, len: usize) -> *mut u8 {
    let input = std::slice::from_raw_parts(ptr, len);
    let out = match std::str::from_utf8(input)
        .map_err(|e| e.to_string())
        .and_then(|s| serde_json::from_str::<Value>(s).map_err(|e| e.to_string()))
        .and_then(|args| dispatch(op, &args))
    {
        Ok(v) => json!({"ok": true, "result": v}),
        Err(e) => json!({"ok": false, "error": e}),
    };
    let body = out.to_string().into_bytes();
    let mut buf = Vec::with_capacity(body.len() + 4);
    buf.extend_from_slice(&(body.len() as u32).to_le_bytes());
    buf.extend_from_slice(&body);
    let p = buf.as_mut_ptr();
    std::mem::forget(buf);
    p
}

fn dispatch(op: u32, a: &Value) -> Result<Value, String> {
    match op {
        1 => preview(a),
        2 => check(a),
        3 => compile(a),
        4 => import(a),
        5 => gs1(a),
        _ => Err(format!("unknown op {op}")),
    }
}

fn dpi(a: &Value) -> Result<u32, String> {
    match a.get("dpi").and_then(Value::as_u64) {
        None => Ok(203),
        Some(d @ (203 | 300 | 600)) => Ok(d as u32),
        Some(d) => Err(format!("dpi must be 203, 300 or 600, not {d}")),
    }
}

fn s<'a>(a: &'a Value, k: &str) -> Result<&'a str, String> {
    a.get(k).and_then(Value::as_str).ok_or_else(|| format!("missing {k}"))
}

fn template(a: &Value) -> Result<anoomark_core::Template, String> {
    let j = match a.get("template") {
        Some(Value::String(s)) => s.clone(),
        Some(v @ Value::Object(_)) => v.to_string(),
        _ => return Err("missing template".into()),
    };
    anoomark_core::Template::from_json(&j).map_err(|e| format!("invalid template: {e}"))
}

fn data(a: &Value) -> Result<anoomark_core::Data, String> {
    let mut out = anoomark_core::Data::new();
    if let Some(Value::Object(m)) = a.get("data") {
        for (k, v) in m {
            let s = match v {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                Value::Bool(b) => b.to_string(),
                _ => return Err(format!("data.{k} must be a string, number or boolean")),
            };
            out.insert(k.clone(), s);
        }
    }
    Ok(out)
}

/// ZPL from `zpl`, or from `template` + `data`.
fn zpl_of(a: &Value, dpi: u32) -> Result<String, String> {
    if let Some(z) = a.get("zpl").and_then(Value::as_str) {
        return Ok(z.to_string());
    }
    template(a)?
        .compile_zpl(&data(a)?, dpi)
        .map_err(|e| format!("template does not compile: {e}"))
}

fn preview(a: &Value) -> Result<Value, String> {
    let dpi = dpi(a)?;
    let zpl = zpl_of(a, dpi)?;
    let label = anoomark_zpl::render(&zpl, dpi);
    let mm = |d: f64| (d * 25.4 / f64::from(dpi) * 10.0).round() / 10.0;
    let warnings: Vec<Value> = label
        .warnings
        .iter()
        .map(|w| json!({"command": w.command, "offset": w.offset, "message": w.message}))
        .collect();
    let symbols: Vec<Value> = label
        .symbols
        .iter()
        .map(|s| json!({"symbology": s.symbology.name(), "area": [s.x, s.y, s.w, s.h], "data": s.data, "gs1": s.gs1}))
        .collect();
    let texts: Vec<Value> = label
        .shapes
        .iter()
        .filter_map(|s| match s {
            anoomark_zpl::Shape::Text { text, .. } => Some(json!(text)),
            _ => None,
        })
        .collect();
    let mut v = Map::new();
    v.insert("texts".into(), json!(texts));
    v.insert("dpi".into(), json!(dpi));
    v.insert("size_mm".into(), json!([mm(label.width), mm(label.height)]));
    v.insert("symbols".into(), json!(symbols));
    v.insert("warnings".into(), json!(warnings));
    v.insert("svg".into(), json!(label.to_svg()));
    v.insert("zpl".into(), json!(zpl));
    Ok(Value::Object(v))
}

fn check(a: &Value) -> Result<Value, String> {
    let dpi = dpi(a)?;
    let zpl = zpl_of(a, dpi)?;
    let r = anoomark_check::check_zpl(&zpl, dpi);
    let mut v = serde_json::to_value(&r).map_err(|e| e.to_string())?;
    v["passed"] = json!(r.passed());
    v["errors"] = json!(r.errors());
    v["warnings"] = json!(r.warnings());
    v["text"] = json!(r.to_text());
    Ok(v)
}

fn compile(a: &Value) -> Result<Value, String> {
    let dpi = dpi(a)?;
    let zpl = template(a)?
        .compile_zpl(&data(a)?, dpi)
        .map_err(|e| format!("template does not compile: {e}"))?;
    Ok(json!({"zpl": zpl, "dpi": dpi}))
}

fn import(a: &Value) -> Result<Value, String> {
    let dpi = dpi(a)?;
    let name = a.get("name").and_then(Value::as_str).unwrap_or("imported");
    let imp = anoomark_core::import_zpl(s(a, "zpl")?, dpi, name);
    Ok(json!({"template": serde_json::to_value(&imp.template).map_err(|e| e.to_string())?, "warnings": imp.warnings}))
}

fn gs1(a: &Value) -> Result<Value, String> {
    let m = anoomark_gs1::Message::parse(s(a, "input")?).map_err(|e| format!("invalid GS1 data: {e}"))?;
    let elements: Vec<Value> = m
        .elements()
        .iter()
        .map(|e| json!({"ai": e.ai, "value": e.value, "title": anoomark_gs1::lookup(&e.ai).map(|i| i.title.clone())}))
        .collect();
    Ok(json!({"elements": elements, "element_string": m.to_bracketed(),
        "digital_link": m.to_digital_link("https://id.gs1.org").ok()}))
}

static mut LAST_PANIC: String = String::new();

/// Install a panic hook that keeps the message for `am_last_panic`.
#[no_mangle]
pub extern "C" fn am_init() {
    std::panic::set_hook(Box::new(|info| unsafe {
        LAST_PANIC = info.to_string();
    }));
}

/// Pointer to a length-prefixed copy of the last panic message.
#[no_mangle]
#[allow(static_mut_refs)]
pub extern "C" fn am_last_panic() -> *mut u8 {
    let body = unsafe { LAST_PANIC.clone() }.into_bytes();
    let mut buf = Vec::with_capacity(body.len() + 4);
    buf.extend_from_slice(&(body.len() as u32).to_le_bytes());
    buf.extend_from_slice(&body);
    let p = buf.as_mut_ptr();
    std::mem::forget(buf);
    p
}
