//! An MCP server so an LLM can drive the browser.
//!
//! Speaks JSON-RPC 2.0 over HTTP POST, on localhost unless the user picks another address. The
//! request path carries a token generated at startup, so another program cannot drive the browser
//! by guessing the port.
//!
//! The HTTP side lives on its own thread; every tool call is handed to the UI thread through
//! `dispatch`, because WebView2 may only be touched there.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::Arc;

use serde_json::{json, Value};

/// What an LLM asked the browser to do. Executed on the UI thread.
#[derive(Clone, Debug, PartialEq)]
pub enum Call {
    ListTabs,
    NewTab { url: Option<String>, activate: bool },
    CloseTab { tab: u64 },
    ActivateTab { tab: u64 },
    Navigate { tab: Option<u64>, url: String },
    Back { tab: Option<u64> },
    Forward { tab: Option<u64> },
    Reload { tab: Option<u64> },
    PageText { tab: Option<u64> },
    PageHtml { tab: Option<u64> },
    ExecuteJs { tab: Option<u64>, script: String },
    Screenshot { tab: Option<u64> },
    /// A passthrough call into the bundled Violentmonkey over its agent bridge.
    Bridge { tool: String, params: serde_json::Value },
}

/// Runs a [`Call`] and returns its result, or a message explaining why it could not run.
pub type Dispatcher = Arc<dyn Fn(Call) -> Result<Value, String> + Send + Sync>;

/// Takes over a connection whose WebSocket handshake the endpoint has just completed.
///
/// The Violentmonkey bridge wants the extension's socket on the same port an MCP client is
/// configured with, and this is how the two share one listener.
pub type WsSink = Arc<dyn Fn(TcpStream) + Send + Sync>;

pub const SERVER_NAME: &str = "litebrowser";
const DEFAULT_PROTOCOL: &str = "2025-06-18";

/// How a bridge tool names the tab it works on. The number is ours, the same one `list_tabs`
/// prints; the extension's internal ids never surface, [`crate::vm_bridge::tab_params`] translates.
const VM_TAB_ID: &str = "Tab id from list_tabs";

/// Starts the server on `addr` (port 0 picks a free one) and returns the address it actually bound.
/// The listener thread runs until the process exits. `on_upgrade`, when given, carries the
/// extension's WebSocket on this same port.
pub fn serve(
    addr: SocketAddr,
    token: String,
    dispatch: Dispatcher,
    on_upgrade: Option<WsSink>,
) -> std::io::Result<SocketAddr> {
    let listener = TcpListener::bind(addr)?;
    let bound = listener.local_addr()?;
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let token = token.clone();
            let dispatch = dispatch.clone();
            let on_upgrade = on_upgrade.clone();
            // One connection at a time is plenty for a single LLM session, but a slow page should
            // not wedge the listener, so each connection gets its own thread.
            std::thread::spawn(move || handle_connection(stream, &token, &dispatch, on_upgrade.as_ref()));
        }
    });
    Ok(bound)
}

fn handle_connection(
    stream: TcpStream,
    token: &str,
    dispatch: &Dispatcher,
    on_upgrade: Option<&WsSink>,
) {
    let mut out = stream;
    let Some(request) = read_request(&mut out) else {
        let _ = write_response(&mut out, 400, "application/json", b"{}");
        return;
    };
    // The extension asks for a WebSocket upgrade on the same port: hand it over once the
    // handshake is written, and it speaks its own protocol from there.
    if request.upgrade.is_some() {
        let (Some(sink), Some(key)) = (on_upgrade, request.ws_key.as_deref()) else {
            let _ = write_response(&mut out, 400, "text/plain", b"adapter not available on this port");
            return;
        };
        if write_upgrade(&mut out, key).is_err() {
            return;
        }
        sink(out);
        return;
    }
    if request.path.trim_end_matches('/') != format!("/mcp/{token}") {
        let _ = write_response(&mut out, 404, "text/plain", b"not found");
        return;
    }
    if request.method != "POST" {
        // A GET is how some clients probe the endpoint; say it is alive but needs POST.
        let _ = write_response(&mut out, 405, "text/plain", b"POST JSON-RPC to this URL");
        return;
    }
    let response = match serde_json::from_str::<Value>(&request.body) {
        Ok(message) => handle_message(&message, dispatch),
        Err(e) => Some(error_response(Value::Null, -32700, &format!("parse error: {e}"))),
    };
    match response {
        // Notifications get no body, just an acknowledgement.
        None => {
            let _ = write_response(&mut out, 202, "application/json", b"");
        }
        Some(value) => {
            let body = serde_json::to_vec(&value).unwrap_or_else(|_| b"{}".to_vec());
            let _ = write_response(&mut out, 200, "application/json", &body);
        }
    }
}

struct Request {
    method: String,
    path: String,
    body: String,
    /// The `Upgrade` header, when the client asked for a WebSocket.
    upgrade: Option<String>,
    /// The `Sec-WebSocket-Key` that answer has to be derived from.
    ws_key: Option<String>,
}

/// The largest HTTP head this endpoint will read; a request that needs more is not one of its own.
const MAX_HEAD: usize = 64 * 1024;

/// Reads the request line and headers out of `stream`, and stops exactly at the blank line after
/// them — not one byte past it.
///
/// `BufReader` was the obvious way to do this and the wrong one: it reads ahead into its own buffer,
/// so bytes the client sent after the head sat in that buffer and nowhere else. For an ordinary
/// POST that costs nothing, but the request may be a WebSocket upgrade, whose socket is handed
/// over to [`crate::vm_bridge::attach`] as a raw `TcpStream` — the read-ahead would disappear with
/// the discarded reader, taking the extension's first frames with it.
///
/// Whether those bytes can exist before the answer goes out: RFC 6455 has the client wait for the
/// `101` and any browser WebSocket does, so the extension cannot be the one that sends them, and
/// the loss was not reproducible against it. Reading only up to the blank line removes the question
/// altogether, at the price of one `read` per byte of a few hundred bytes once per connection.
fn read_head(stream: &mut TcpStream) -> Option<String> {
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while head.len() < MAX_HEAD {
        match stream.read(&mut byte) {
            Ok(1) => head.push(byte[0]),
            Ok(_) => return None, // the peer closed before the head was complete
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return None,
        }
        if head.ends_with(b"\r\n\r\n") {
            return String::from_utf8(head).ok();
        }
    }
    None
}

fn read_request(stream: &mut TcpStream) -> Option<Request> {
    let head = read_head(stream)?;
    let mut lines = head.split("\r\n");
    let mut parts = lines.next()?.split_whitespace();
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();

    let mut content_length = 0usize;
    let mut upgrade = None;
    let mut ws_key = None;
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            let value = value.trim();
            if name.eq_ignore_ascii_case("content-length") {
                content_length = value.parse().unwrap_or(0);
            } else if name.eq_ignore_ascii_case("upgrade") {
                upgrade = Some(value.to_string());
            } else if name.eq_ignore_ascii_case("sec-websocket-key") {
                ws_key = Some(value.to_string());
            }
        }
    }
    let mut body = vec![0u8; content_length.min(16 * 1024 * 1024)];
    if !body.is_empty() {
        stream.read_exact(&mut body).ok()?;
    }
    Some(Request {
        method,
        path,
        body: String::from_utf8_lossy(&body).into_owned(),
        upgrade,
        ws_key,
    })
}

/// Answers a WebSocket handshake, so the extension can use this port as its own.
fn write_upgrade(out: &mut TcpStream, key: &str) -> std::io::Result<()> {
    let header = format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\
         Sec-WebSocket-Accept: {}\r\n\r\n",
        ws_accept(key)
    );
    out.write_all(header.as_bytes())?;
    out.flush()
}

/// The `Sec-WebSocket-Accept` value RFC 6455 requires: the client's key, our GUID, SHA-1, base64.
fn ws_accept(key: &str) -> String {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;
    use sha1::{Digest, Sha1};
    let mut sha1 = Sha1::new();
    sha1.update(key.as_bytes());
    sha1.update(b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
    STANDARD.encode(sha1.finalize())
}

fn write_response(out: &mut TcpStream, status: u16, content_type: &str, body: &[u8]) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        404 => "Not Found",
        405 => "Method Not Allowed",
        _ => "Error",
    };
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    out.write_all(header.as_bytes())?;
    out.write_all(body)?;
    out.flush()
}

/// Handles one JSON-RPC message. Returns `None` for notifications (no reply expected).
pub fn handle_message(message: &Value, dispatch: &Dispatcher) -> Option<Value> {
    let id = message.get("id").cloned().unwrap_or(Value::Null);
    let method = message.get("method").and_then(Value::as_str).unwrap_or_default();
    let params = message.get("params").cloned().unwrap_or(json!({}));
    let is_notification = message.get("id").is_none();

    let result = match method {
        "initialize" => {
            let protocol = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or(DEFAULT_PROTOCOL)
                .to_string();
            Ok(json!({
                "protocolVersion": protocol,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": SERVER_NAME, "version": env!("CARGO_PKG_VERSION") },
            }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tool_definitions() })),
        "tools/call" => call_tool(&params, dispatch),
        _ if is_notification => return None,
        _ => Err((-32601, format!("unknown method: {method}"))),
    };

    if is_notification {
        return None;
    }
    Some(match result {
        Ok(value) => json!({ "jsonrpc": "2.0", "id": id, "result": value }),
        Err((code, message)) => error_response(id, code, &message),
    })
}

fn error_response(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// Runs a `tools/call`. Tool failures are reported as `isError` results, not JSON-RPC errors,
/// so the model sees the message and can adjust.
fn call_tool(params: &Value, dispatch: &Dispatcher) -> Result<Value, (i64, String)> {
    let name = params.get("name").and_then(Value::as_str).unwrap_or_default();
    let args = params.get("arguments").cloned().unwrap_or(json!({}));
    let tab = args.get("tab_id").and_then(Value::as_u64);
    let text_arg = |key: &str| args.get(key).and_then(Value::as_str).map(str::to_string);

    let call = match name {
        "list_tabs" => Call::ListTabs,
        "new_tab" => Call::NewTab {
            url: text_arg("url"),
            activate: args.get("activate").and_then(Value::as_bool).unwrap_or(true),
        },
        "close_tab" => match tab {
            Some(tab) => Call::CloseTab { tab },
            None => return Ok(tool_error("close_tab needs tab_id")),
        },
        "activate_tab" => match tab {
            Some(tab) => Call::ActivateTab { tab },
            None => return Ok(tool_error("activate_tab needs tab_id")),
        },
        "navigate" => match text_arg("url") {
            Some(url) => Call::Navigate { tab, url },
            None => return Ok(tool_error("navigate needs url")),
        },
        "go_back" => Call::Back { tab },
        "go_forward" => Call::Forward { tab },
        "reload" => Call::Reload { tab },
        "get_page_text" => Call::PageText { tab },
        "get_page_html" => Call::PageHtml { tab },
        "execute_js" => match text_arg("script") {
            Some(script) => Call::ExecuteJs { tab, script },
            None => return Ok(tool_error("execute_js needs script")),
        },
        "screenshot" => Call::Screenshot { tab },
        name if name.starts_with("vm_") => {
            // A name this browser does not advertise is a stale client, not something to hand to
            // the extension: it would only answer with its own "unknown tool" for a tool of ours.
            if !tool_definitions().iter().any(|t| t["name"] == name) {
                return Err((-32602, format!("unknown tool: {name}")));
            }
            // The bridge tools pass their arguments through untouched: the extension's own
            // agent protocol validates them and answers with a structured error otherwise.
            Call::Bridge { tool: name[3..].to_string(), params: args }
        }
        other => return Err((-32602, format!("unknown tool: {other}"))),
    };

    let is_screenshot = matches!(call, Call::Screenshot { .. });
    Ok(match dispatch(call) {
        Ok(value) if is_screenshot => {
            let data = value.get("png_base64").and_then(Value::as_str).unwrap_or_default();
            json!({ "content": [{ "type": "image", "data": data, "mimeType": "image/png" }] })
        }
        Ok(value) => {
            let text = value.as_str().map(str::to_string).unwrap_or_else(|| {
                serde_json::to_string_pretty(&value).unwrap_or_else(|_| value.to_string())
            });
            json!({ "content": [{ "type": "text", "text": text }] })
        }
        Err(message) => tool_error(&message),
    })
}

fn tool_error(message: &str) -> Value {
    json!({ "content": [{ "type": "text", "text": message }], "isError": true })
}

/// Tool list. `tab_id` is optional everywhere it appears: the active tab is used when omitted.
pub fn tool_definitions() -> Vec<Value> {
    let tab_id = json!({ "type": "integer", "description": "Tab id from list_tabs; the active tab when omitted" });
    let no_args = |name: &str, description: &str, with_tab: bool| {
        let properties = if with_tab { json!({ "tab_id": tab_id }) } else { json!({}) };
        json!({
            "name": name,
            "description": description,
            "inputSchema": { "type": "object", "properties": properties },
        })
    };
    vec![
        no_args("list_tabs", "List the open tabs with their id, title, URL and which one is active.", false),
        json!({
            "name": "new_tab",
            "description": "Open a new tab, optionally at a URL.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string", "description": "URL to open; a blank tab when omitted" },
                    "activate": { "type": "boolean", "description": "Switch to the new tab (default true)" },
                },
            },
        }),
        json!({
            "name": "close_tab",
            "description": "Close a tab by id.",
            "inputSchema": { "type": "object", "properties": { "tab_id": tab_id }, "required": ["tab_id"] },
        }),
        json!({
            "name": "activate_tab",
            "description": "Bring a tab to the foreground by id.",
            "inputSchema": { "type": "object", "properties": { "tab_id": tab_id }, "required": ["tab_id"] },
        }),
        json!({
            "name": "navigate",
            "description": "Load a URL in a tab.",
            "inputSchema": {
                "type": "object",
                "properties": { "url": { "type": "string" }, "tab_id": tab_id },
                "required": ["url"],
            },
        }),
        no_args("go_back", "Go back in a tab's history.", true),
        no_args("go_forward", "Go forward in a tab's history.", true),
        no_args("reload", "Reload a tab.", true),
        no_args("get_page_text", "Get the visible text of a page (document.body.innerText).", true),
        no_args("get_page_html", "Get a page's full HTML.", true),
        json!({
            "name": "execute_js",
            "description": "Run JavaScript in a page and return its result as JSON. Use this to click \
                            elements or fill forms, e.g. document.querySelector('#id').click().",
            "inputSchema": {
                "type": "object",
                "properties": { "script": { "type": "string" }, "tab_id": tab_id },
                "required": ["script"],
            },
        }),
        no_args(
            "screenshot",
            "Capture a PNG screenshot of the tab on screen. Background tabs cannot be captured; activate_tab first.",
            true,
        ),
        vm_tool("vm_scripts_list", "List the userscripts installed in Violentmonkey (bundled).", json!({
            "query": { "type": "string", "description": "Filter by name substring (optional)" },
        }), &[]),
        vm_tool("vm_scripts_get", "Get one userscript's metadata and full code by id.", json!({
            "id": { "type": "integer", "description": "Script id from vm_scripts_list" },
        }), &["id"]),
        vm_tool("vm_scripts_write", "Create or update a userscript from its code (a full // ==UserScript== block).", json!({
            "code": { "type": "string", "description": "The userscript source, with its ==UserScript== header" },
            "id": { "type": "integer", "description": "Existing script id to update (omit to create)" },
            "enabled": { "type": "boolean", "description": "Enable it right away (default true)" },
        }), &["code"]),
        vm_tool("vm_scripts_set_enabled", "Enable or disable a userscript.", json!({
            "id": { "type": "integer" },
            "enabled": { "type": "boolean" },
        }), &["id", "enabled"]),
        vm_tool("vm_scripts_delete", "Delete a userscript.", json!({
            "id": { "type": "integer" },
        }), &["id"]),
        vm_tool("vm_tab_scripts", "List the userscripts currently injected into a tab's page.", json!({
            "tabId": { "type": "integer", "description": VM_TAB_ID },
        }), &["tabId"]),
        vm_tool("vm_tab_reload", "Reload a tab through Violentmonkey (re-runs its scripts).", json!({
            "tabId": { "type": "integer", "description": VM_TAB_ID },
        }), &["tabId"]),
        vm_tool("vm_script_logs", "Get the GM_log entries a userscript wrote in a tab.", json!({
            "tabId": { "type": "integer", "description": VM_TAB_ID },
            "scriptId": { "type": "integer", "description": "Only entries of this script (optional)" },
            "afterSeq": { "type": "integer", "description": "Only entries newer than this seq (optional)" },
            "limit": { "type": "integer", "description": "How many entries to return, up to 500 (optional)" },
        }), &["tabId"]),
        vm_tool("vm_scripts_test_match", "Check which URLs a userscript's @match rules would run on.", json!({
            "code": { "type": "string", "description": "Userscript code to parse" },
            "url": { "type": "string", "description": "The URL to test" },
        }), &["code", "url"]),
    ]
}

/// A Violentmonkey bridge tool: the arguments go to the extension as they are.
fn vm_tool(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": properties,
            "required": required,
        },
    })
}

/// A URL-safe random token for the endpoint path.
pub fn generate_token() -> String {
    let mut bytes = [0u8; 16];
    if getrandom::getrandom(&mut bytes).is_err() {
        // Still unique per run, just less random.
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        bytes.copy_from_slice(&nanos.to_le_bytes().repeat(2)[..16]);
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The endpoint token, kept in `path` across runs: a client was configured with the URL once, and
/// a token that changed on every restart would make that configuration stale each time.
/// A missing or damaged file means a fresh token, written back for the next start.
pub fn load_or_create_token(path: &std::path::Path) -> String {
    if let Some(token) = std::fs::read_to_string(path).ok().map(|text| text.trim().to_string()) {
        if is_token(&token) {
            return token;
        }
    }
    let token = generate_token();
    let _ = crate::paths::write_atomic(path, token.as_bytes());
    token
}

/// What the endpoint path accepts: the 32 hex digits [`generate_token`] writes.
fn is_token(text: &str) -> bool {
    text.len() == 32 && text.bytes().all(|b| b.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;
    use std::sync::Mutex;

    /// Records the calls it receives and answers with a canned value.
    fn recorder() -> (Dispatcher, Arc<Mutex<Vec<Call>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = seen.clone();
        let dispatch: Dispatcher = Arc::new(move |call| {
            sink.lock().unwrap().push(call.clone());
            match call {
                Call::Screenshot { .. } => Ok(json!({ "png_base64": "aGk=" })),
                Call::PageText { .. } => Ok(json!("hello page")),
                _ => Ok(json!({ "ok": true })),
            }
        });
        (dispatch, seen)
    }

    fn call(name: &str, arguments: Value) -> Value {
        json!({ "jsonrpc": "2.0", "id": 7, "method": "tools/call",
                "params": { "name": name, "arguments": arguments } })
    }

    #[test]
    fn initialize_echoes_the_protocol_and_advertises_tools() {
        let (dispatch, _) = recorder();
        let msg = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize",
                          "params": { "protocolVersion": "2024-11-05" } });
        let reply = handle_message(&msg, &dispatch).unwrap();
        assert_eq!(reply["result"]["protocolVersion"], "2024-11-05");
        assert_eq!(reply["result"]["serverInfo"]["name"], SERVER_NAME);
        assert!(reply["result"]["capabilities"]["tools"].is_object());
    }

    #[test]
    fn notifications_get_no_reply() {
        let (dispatch, _) = recorder();
        let msg = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        assert!(handle_message(&msg, &dispatch).is_none());
    }

    /// The extension's own tab ids never surface: the agent lists tabs through this browser.
    #[test]
    fn the_extension_does_not_advertise_a_tab_list_of_its_own() {
        let tools = tool_definitions();
        let names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
        assert!(!names.contains(&"vm_tabs_list"), "{names:?}");
        for name in ["vm_tab_scripts", "vm_tab_reload", "vm_script_logs"] {
            let tool = tools.iter().find(|t| t["name"] == name).unwrap_or_else(|| panic!("{name} is missing"));
            assert_eq!(tool["inputSchema"]["properties"]["tabId"]["description"], VM_TAB_ID);
        }
    }

    #[test]
    fn every_advertised_tool_is_dispatchable() {
        let (dispatch, seen) = recorder();
        let tools = tool_definitions();
        assert!(!tools.is_empty());
        for tool in &tools {
            let name = tool["name"].as_str().unwrap();
            // Supply the arguments each tool requires.
            let args = match name {
                "close_tab" | "activate_tab" => json!({ "tab_id": 3 }),
                "navigate" => json!({ "url": "https://example.com" }),
                "execute_js" => json!({ "script": "1+1" }),
                _ => json!({}),
            };
            let reply = handle_message(&call(name, args), &dispatch).unwrap();
            assert!(reply.get("error").is_none(), "{name} returned a JSON-RPC error: {reply}");
            assert_ne!(reply["result"]["isError"], json!(true), "{name} failed: {reply}");
        }
        assert_eq!(seen.lock().unwrap().len(), tools.len());
    }

    #[test]
    fn arguments_reach_the_dispatcher() {
        let (dispatch, seen) = recorder();
        handle_message(&call("navigate", json!({ "url": "https://a.com", "tab_id": 2 })), &dispatch);
        handle_message(&call("new_tab", json!({ "url": "https://b.com", "activate": false })), &dispatch);
        let seen = seen.lock().unwrap();
        assert_eq!(seen[0], Call::Navigate { tab: Some(2), url: "https://a.com".into() });
        assert_eq!(seen[1], Call::NewTab { url: Some("https://b.com".into()), activate: false });
    }

    #[test]
    fn missing_required_arguments_are_tool_errors_not_crashes() {
        let (dispatch, seen) = recorder();
        let reply = handle_message(&call("navigate", json!({})), &dispatch).unwrap();
        assert_eq!(reply["result"]["isError"], json!(true));
        assert!(reply["result"]["content"][0]["text"].as_str().unwrap().contains("url"));
        assert!(seen.lock().unwrap().is_empty(), "nothing should reach the browser");
    }

    /// A client that still knows `vm_tabs_list` gets told it is gone instead of a bridge call.
    #[test]
    fn a_bridge_tool_that_is_no_longer_advertised_is_refused() {
        let (dispatch, seen) = recorder();
        let reply = handle_message(&call("vm_tabs_list", json!({})), &dispatch).unwrap();
        assert_eq!(reply["error"]["code"], json!(-32602));
        assert!(reply["error"]["message"].as_str().unwrap().contains("vm_tabs_list"));
        assert!(seen.lock().unwrap().is_empty(), "nothing should reach the extension");
    }

    #[test]
    fn a_failing_call_is_reported_to_the_model() {
        let dispatch: Dispatcher = Arc::new(|_| Err("no such tab".into()));
        let reply = handle_message(&call("reload", json!({ "tab_id": 99 })), &dispatch).unwrap();
        assert_eq!(reply["result"]["isError"], json!(true));
        assert_eq!(reply["result"]["content"][0]["text"], "no such tab");
    }

    #[test]
    fn text_and_image_results_are_shaped_for_mcp() {
        let (dispatch, _) = recorder();
        let text = handle_message(&call("get_page_text", json!({})), &dispatch).unwrap();
        assert_eq!(text["result"]["content"][0]["type"], "text");
        assert_eq!(text["result"]["content"][0]["text"], "hello page");

        let shot = handle_message(&call("screenshot", json!({})), &dispatch).unwrap();
        assert_eq!(shot["result"]["content"][0]["type"], "image");
        assert_eq!(shot["result"]["content"][0]["mimeType"], "image/png");
        assert_eq!(shot["result"]["content"][0]["data"], "aGk=");
    }

    #[test]
    fn vm_tools_pass_through_to_the_bridge_call() {
        let (dispatch, seen) = recorder();
        let msg = json!({ "jsonrpc": "2.0", "id": 9, "method": "tools/call",
                "params": { "name": "vm_scripts_list", "arguments": { "query": "dark" } } });
        let reply = handle_message(&msg, &dispatch).unwrap();
        let text = reply["result"]["content"][0]["text"].as_str().unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(text).unwrap(), json!({ "ok": true }));
        let calls = seen.lock().unwrap();
        assert_eq!(calls.len(), 1);
        match &calls[0] {
            Call::Bridge { tool, params } => {
                assert_eq!(tool, "scripts_list");
                assert_eq!(params["query"], "dark");
            }
            other => panic!("wrong call: {other:?}"),
        }
    }

    #[test]
    fn unknown_methods_and_tools_are_rejected() {
        let (dispatch, _) = recorder();
        let msg = json!({ "jsonrpc": "2.0", "id": 1, "method": "nope" });
        assert_eq!(handle_message(&msg, &dispatch).unwrap()["error"]["code"], -32601);
        let reply = handle_message(&call("fly", json!({})), &dispatch).unwrap();
        assert_eq!(reply["error"]["code"], -32602);
    }

    #[test]
    fn tokens_are_unique_and_url_safe() {
        let a = generate_token();
        let b = generate_token();
        assert_ne!(a, b);
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn the_endpoint_token_survives_a_restart() {
        let dir = std::env::temp_dir().join(format!("lb-mcp-token-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("mcp-token.txt");

        let first = load_or_create_token(&file);
        assert!(is_token(&first), "{first}");
        assert_eq!(load_or_create_token(&file), first, "the same token comes back");
        // A damaged file must not lock a client out of the endpoint forever.
        std::fs::write(&file, "not a token").unwrap();
        let replaced = load_or_create_token(&file);
        assert!(is_token(&replaced), "{replaced}");
        assert_eq!(load_or_create_token(&file), replaced);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_websocket_handshake_leaves_later_bytes_on_the_socket() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let mut client = TcpStream::connect(addr).unwrap();
        let (mut server, _) = listener.accept().unwrap();
        let head = "GET /mcp HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\n\
                    Connection: Upgrade\r\nSec-WebSocket-Key: abc\r\n\r\n";
        client.write_all(head.as_bytes()).unwrap();
        // A client that does not wait for the `101` before it speaks: its first frames travel with
        // the head. Reading them into a buffer here would lose them when the socket is handed over.
        client.write_all(b"\x81\x05hello").unwrap();

        let request = read_request(&mut server).expect("the head is read");
        assert_eq!(request.method, "GET");
        assert_eq!(request.upgrade.as_deref(), Some("websocket"));
        assert_eq!(request.ws_key.as_deref(), Some("abc"));
        assert_eq!(request.body, "", "an upgrade carries no body");

        let mut rest = [0u8; 7];
        server.read_exact(&mut rest).unwrap();
        assert_eq!(&rest, b"\x81\x05hello", "the frames after the head stay on the socket");
    }

    #[test]
    fn the_endpoint_requires_the_token_and_answers_json_rpc() {
        let (dispatch, _) = recorder();
        let token = generate_token();
        let addr = serve((Ipv4Addr::LOCALHOST, 0).into(), token.clone(), dispatch, None).unwrap();

        let post = |path: &str, body: &str| -> String {
            let mut stream = TcpStream::connect(addr).unwrap();
            let request = format!(
                "POST {path} HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(request.as_bytes()).unwrap();
            let mut response = String::new();
            stream.read_to_string(&mut response).unwrap();
            response
        };

        let body = r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#;
        let good = post(&format!("/mcp/{token}"), body);
        assert!(good.starts_with("HTTP/1.1 200"), "{good}");
        assert!(good.contains("list_tabs"));

        let bad = post("/mcp/wrong-token", body);
        assert!(bad.starts_with("HTTP/1.1 404"), "{bad}");
    }
}
