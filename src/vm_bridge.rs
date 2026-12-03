//! The agent bridge the bundled Violentmonkey connects to as a WebSocket client, so the browser
//! (and the LLM driving it over MCP) can call the extension's own tools: list userscripts, write
//! and enable them, reload tabs, read logs. The extension opens the connection itself once its
//! user approves it (the `violentmonkey.github.io/mcp_connect?port=…&token=…` link), and speaks a
//! tiny JSON protocol: it says hello with the token, we answer `ready`, then either side sends
//! calls and results by id. Only loopback peers are accepted, and every connection must present
//! the token, so a random local process can't drive the user's userscripts.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::Duration;
use serde_json::{json, Value};
use tungstenite::Message;

/// How long a `call` waits for the extension's answer. The MCP layer waits longer than this, so
/// a hung call reports its own reason instead of the generic "browser did not reply in time".
const CALL_TIMEOUT: Duration = Duration::from_secs(15);
/// The bridge tries this port first, then the one it used last time, then walks up a little: the
/// extension remembers the port it approved, so a port that moves for no reason costs the user a
/// re-pairing. The connect link in the settings page always carries the real one.
const BASE_PORT: u16 = 29527;
const PORT_ATTEMPTS: u16 = 10;

#[allow(dead_code)]
struct Client {
    /// Outgoing `Message`s, consumed by the connection's own thread.
    tx: mpsc::Sender<Message>,
    /// The connection thread's id, so cleanup only drops the client that owns it.
    thread: std::thread::ThreadId,
    tools: Vec<String>,
    info: String,
}

struct Shared {
    token: String,
    /// The connected extension, if any.
    client: Option<Client>,
    /// Where to deliver each call's result, keyed by its id.
    replies: HashMap<u64, mpsc::Sender<Result<Value, String>>>,
    next_id: u64,
    /// The address the listener ended up on, for the connect link.
    bound: Option<SocketAddr>,
    /// The port the MCP endpoint bound: it carries the extension's socket as well when it is
    /// enabled, and that is the port the connect link should name.
    mcp_port: Option<u16>,
}

static SHARED: OnceLock<Arc<Mutex<Shared>>> = OnceLock::new();

fn shared(token: String) -> Arc<Mutex<Shared>> {
    SHARED.get_or_init(|| {
        Arc::new(Mutex::new(Shared {
            token,
            client: None,
            replies: HashMap::new(),
            next_id: 0,
            bound: None,
            mcp_port: None,
        }))
    })
    .clone()
}

/// Names the port the MCP endpoint bound, so [`connect_url`] points the extension at that one.
pub fn set_mcp_port(port: u16) {
    if let Some(shared) = SHARED.get() {
        shared.lock().unwrap().mcp_port = Some(port);
    }
}

/// Serves one connection whose WebSocket handshake the MCP listener has already completed.
pub fn attach(stream: TcpStream) {
    let Some(shared) = SHARED.get().cloned() else { return };
    // Only the machine's own processes may connect at all.
    if !stream.peer_addr().map(|a| a.ip().is_loopback()).unwrap_or(false) {
        return;
    }
    let _ = stream.set_read_timeout(Some(Duration::from_millis(300)));
    std::thread::spawn(move || {
        let sock = tungstenite::WebSocket::from_raw_socket(
            stream,
            tungstenite::protocol::Role::Server,
            None,
        );
        run_socket(sock, shared);
    });
}

/// Starts listening on loopback and serves the bridge until the process exits. Returns the address
/// it actually bound.
///
/// The port is chosen in a fixed order — [`BASE_PORT`], then the port recorded in `port_file` (the
/// one this bridge used last run, which is the one the extension may have approved), then a few
/// neighbours — and the result is written back, so an unchanged machine keeps the same port.
pub fn serve(token: String, port_file: &std::path::Path) -> std::io::Result<SocketAddr> {
    let shared = shared(token);
    let host = IpAddr::from([127, 0, 0, 1]);
    let remembered = std::fs::read_to_string(port_file)
        .ok()
        .and_then(|text| text.trim().parse::<u16>().ok());
    let mut candidates = vec![BASE_PORT];
    candidates.extend(remembered.filter(|p| *p != BASE_PORT));
    candidates.extend((0..PORT_ATTEMPTS).map(|i| BASE_PORT + i).filter(|p| *p != BASE_PORT));
    candidates.dedup();
    let listener = candidates
        .into_iter()
        .find_map(|port| TcpListener::bind(SocketAddr::new(host, port)).ok())
        .ok_or_else(|| std::io::Error::other("все порты моста заняты"))?;
    let bound = listener.local_addr()?;
    let _ = crate::paths::write_atomic(port_file, bound.port().to_string().as_bytes());
    shared.lock().unwrap().bound = Some(bound);
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let shared = shared.clone();
            // One extension at a time: a second one replaces the first only after its own hello.
            std::thread::spawn(move || handle_connection(stream, shared));
        }
    });
    Ok(bound)
}

/// The `mcp_connect` link the user opens to pair the extension with this bridge.
///
/// The port is the MCP endpoint's when it is running, because that listener carries the
/// extension's socket too; otherwise it is the bridge's own.
pub fn connect_url() -> Option<String> {
    let shared = SHARED.get()?;
    let s = shared.lock().unwrap();
    let port = s.mcp_port.or(s.bound.map(|b| b.port()))?;
    Some(format!("https://violentmonkey.github.io/mcp_connect?port={}&token={}", port, s.token))
}

/// Rewrites the tab a bridge call is about into something the extension can resolve.
///
/// The two sides count tabs differently: this browser numbers its own from 1 and that is what
/// `list_tabs` prints, while the extension gets the engine's ids (2087331115 and its kin). The
/// page is the only thing they agree on, so a call that names one of our tabs carries that tab's
/// URL in `tabUrl` and the extension looks the tab up by it. An id we do not know never travels:
/// read on the other side, it would quietly mean a different tab of another namespace.
///
/// A call that names no tab (`scripts_list` and friends) passes through untouched, `url_of` is
/// not consulted.
pub fn tab_params(params: Value, url_of: impl FnOnce(u64) -> Option<String>) -> Result<Value, String> {
    let Some(tab) = params.get("tabId").and_then(Value::as_u64) else { return Ok(params) };
    let url = url_of(tab).ok_or_else(|| format!("Вкладка {tab} не найдена"))?;
    let Value::Object(mut fields) = params else { return Ok(params) };
    fields.remove("tabId");
    fields.insert("tabUrl".to_string(), Value::String(url));
    Ok(Value::Object(fields))
}

/// Calls one of the extension's tools and waits for its result.
pub fn call(tool: &str, params: Value) -> Result<Value, String> {
    let shared = SHARED.get().ok_or("Мост Violentmonkey ещё не запущен")?;
    let (tx, rx) = mpsc::channel();
    let mut id = 0;
    let outgoing = {
        let mut s = shared.lock().unwrap();
        if s.client.is_none() {
            Err("Violentmonkey не подключён к мосту. Откройте настройки → Violentmonkey → «Открыть подключение» и подтвердите в открывшейся вкладке.".to_string())
        } else {
            s.next_id += 1;
            id = s.next_id;
            s.replies.insert(id, tx);
            let text = Message::text(json!({ "type": "call", "id": id, "tool": tool, "params": params }).to_string());
            s.client.as_ref().unwrap().tx.send(text).map_err(|_| "Violentmonkey отключился".to_string())
        }
    };
    outgoing?;
    match rx.recv_timeout(CALL_TIMEOUT) {
        Ok(result) => result,
        Err(_) => {
            if let Some(s) = SHARED.get() {
                s.lock().unwrap().replies.remove(&id);
            }
            Err("Violentmonkey не ответил вовремя".to_string())
        }
    }
}

/// Cuts the extension's connection (the settings page's "Отключить"). The extension reconnects
/// on its own only through a new pairing link, so this is the off switch.
///
/// It really ends the connection, and that is the deliberate choice over "forget the client here":
/// dropping the slot alone left the extension on the other end believing it was still paired — it
/// kept its state `open` and every call died on this side, which is the worst of both. A `Close`
/// frame makes the loss visible on both ends: the extension reports `closed`, drops its saved
/// pairing and stops treating the connection as live.
pub fn disconnect() {
    let Some(shared) = SHARED.get() else { return };
    let told = cut(shared);
    crate::logging::write_line(
        crate::logging::Level::Info,
        file!(),
        line!(),
        if told {
            "vm bridge: closing the extension's connection on request"
        } else {
            "vm bridge: nothing to disconnect, the extension is not connected"
        },
    );
}

/// The bookkeeping of [`disconnect`], split out so a test can drive it with its own `Shared`.
///
/// The client slot goes, every waiting call learns why, and the extension is asked to close.
/// Returns whether there was a connection to end.
fn cut(shared: &Arc<Mutex<Shared>>) -> bool {
    let client = {
        let mut s = shared.lock().unwrap();
        let client = s.client.take();
        for (_, tx) in s.replies.drain() {
            let _ = tx.send(Err("Violentmonkey отключён".to_string()));
        }
        client
    };
    let Some(client) = client else { return false };
    // Queued rather than written here: the connection's own thread is the only one that puts frames
    // on the socket. It writes this one and then leaves — a close frame is answered by any browser
    // WebSocket, so the thread ends the way it does for a socket the extension closed itself, and
    // `cleanup` there takes the socket down with it.
    client
        .tx
        .send(Message::Close(Some(tungstenite::protocol::CloseFrame {
            code: tungstenite::protocol::frame::coding::CloseCode::Normal,
            reason: "disconnected by the browser".into(),
        })))
        .is_ok()
}

/// Whether an extension is currently connected to the bridge.
pub fn connected() -> bool {
    SHARED.get().is_some_and(|s| s.lock().unwrap().client.is_some())
}

/// What the connection thread does per incoming text frame. Split out for tests.
fn handle_text(shared: &Arc<Mutex<Shared>>, text: &str, outgoing: &mpsc::Sender<Message>) -> bool {
    let Ok(msg) = serde_json::from_str::<Value>(text) else { return true };
    match msg.get("type").and_then(Value::as_str) {
        Some("hello") => {
            let token_ok = msg.get("token").and_then(Value::as_str).is_some_and(|t| {
                t == shared.lock().unwrap().token
            });
            if !token_ok {
                // Policy violation: the extension treats 1008 as a final "closed".
                let _ = outgoing.send(Message::Close(Some(tungstenite::protocol::CloseFrame {
                    code: tungstenite::protocol::frame::coding::CloseCode::Policy,
                    reason: "bad token".into(),
                })));
                return false;
            }
            let tools: Vec<String> = msg.get("tools").and_then(Value::as_array).map(|a| {
                a.iter().filter_map(Value::as_str).map(str::to_string).collect()
            }).unwrap_or_default();
            let info = msg.get("client").and_then(|c| {
                Some(format!(
                    "{} {}",
                    c.get("name")?.as_str()?,
                    c.get("version")?.as_str()?
                ))
            }).unwrap_or_else(|| "Violentmonkey".to_string());
            if let Ok(ready) = serde_json::to_string(&json!({ "type": "ready" })) {
                let _ = outgoing.send(Message::text(ready));
            }
            // The pairing is the one event a user has to be able to find in the log: a
            // reconnection after a browser restart looks exactly like the first pairing.
            crate::logging::write_line(
                crate::logging::Level::Info,
                file!(),
                line!(),
                &format!("vm bridge: {info} paired, {} tools", tools.len()),
            );
            let mut s = shared.lock().unwrap();
            // A previous connection's slot dies with its thread; drop it so replies to the old
            // calls fail instead of hanging.
            // The client writes into this connection's own queue: its thread is the one that puts
            // frames on the socket, so a channel of its own would never be read.
            s.client = Some(Client {
                tx: outgoing.clone(),
                thread: std::thread::current().id(),
                tools,
                info,
            });
            true
        }
        Some("result") => {
            let id = msg.get("id").and_then(Value::as_u64);
            let outcome = if msg.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                Ok(msg.get("data").cloned().unwrap_or(Value::Null))
            } else {
                let error = msg.get("error").cloned().unwrap_or(Value::Null);
                let text = error.get("message").and_then(Value::as_str).map(str::to_string)
                    .unwrap_or_else(|| error.to_string());
                Err(text)
            };
            if let Some(id) = id {
                if let Some(tx) = shared.lock().unwrap().replies.remove(&id) {
                    let _ = tx.send(outcome);
                }
            }
            true
        }
        _ => true,
    }
}

fn handle_connection(stream: TcpStream, shared: Arc<Mutex<Shared>>) {
    // Only the machine's own processes may connect at all.
    if !stream.peer_addr().map(|a| a.ip().is_loopback()).unwrap_or(false) {
        return;
    }
    let _ = stream.set_read_timeout(Some(Duration::from_millis(300)));
    let sock = match tungstenite::accept(stream) {
        Ok(sock) => sock,
        Err(e) => {
            log_handshake(&e);
            return;
        }
    };
    run_socket(sock, shared);
}

/// The connection loop once a WebSocket is open, whichever listener carried it.
fn run_socket(mut sock: tungstenite::WebSocket<TcpStream>, shared: Arc<Mutex<Shared>>) {
    let (out_tx, out_rx) = mpsc::channel::<Message>();
    let me = std::thread::current().id();
    loop {
        while let Ok(msg) = out_rx.try_recv() {
            if sock.send(msg).is_err() {
                return cleanup(&shared, me);
            }
        }
        match sock.read() {
            Ok(Message::Text(t)) => {
                if !handle_text(&shared, &t, &out_tx) {
                    return cleanup(&shared, me);
                }
            }
            // The extension pings every ~20 s; tungstenite hands the frame over, we answer.
            Ok(Message::Ping(payload)) => {
                let _ = out_tx.send(Message::Pong(payload));
            }
            Ok(Message::Close(_)) => return cleanup(&shared, me),
            Ok(_) => {}
            Err(tungstenite::Error::Io(e)) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => {}
            Err(_) => return cleanup(&shared, me),
        }
    }
}

/// Drops the connection's bookkeeping: the client slot (only if it is still ours) and every
/// pending reply, so waiting callers learn of the loss instead of timing out blind.
fn cleanup(shared: &Arc<Mutex<Shared>>, me: std::thread::ThreadId) {
    let mut s = shared.lock().unwrap();
    if s.client.as_ref().is_some_and(|c| c.thread == me) {
        s.client = None;
        // Paired with the line `handle_text` writes, so a log reads as one connection and its end.
        crate::logging::write_line(
            crate::logging::Level::Info,
            file!(),
            line!(),
            "vm bridge: the extension disconnected",
        );
    }
    for (_, tx) in s.replies.drain() {
        let _ = tx.send(Err("Violentmonkey отключился".to_string()));
    }
}

fn log_handshake(e: impl std::fmt::Display) {
    crate::logging::write_line(crate::logging::Level::Info, file!(), line!(), &format!("vm bridge handshake failed: {e}"));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup(token: &str) -> Arc<Mutex<Shared>> {
        Arc::new(Mutex::new(Shared {
            token: token.into(),
            client: None,
            replies: HashMap::new(),
            next_id: 0,
            bound: None,
            mcp_port: None,
        }))
    }

    #[test]
    fn hello_with_the_right_token_registers_the_client() {
        let shared = setup("secret");
        let (tx, _rx) = mpsc::channel();
        assert!(handle_text(&shared, r#"{"type":"hello","protocol":1,"token":"secret","client":{"name":"Violentmonkey","version":"2.50.0"},"tools":["scripts_list"]}"#, &tx));
        let s = shared.lock().unwrap();
        let client = s.client.as_ref().unwrap();
        assert_eq!(client.tools, vec!["scripts_list".to_string()]);
        assert_eq!(client.info, "Violentmonkey 2.50.0");
    }

    #[test]
    fn hello_with_the_wrong_token_closes_the_connection() {
        let shared = setup("secret");
        let (tx, _rx) = mpsc::channel();
        assert!(!handle_text(&shared, r#"{"type":"hello","token":"nope"}"#, &tx));
        assert!(shared.lock().unwrap().client.is_none());
    }

    #[test]
    fn the_registered_client_sends_through_the_connection_queue() {
        let shared = setup("secret");
        let (tx, rx) = mpsc::channel();
        assert!(handle_text(&shared, r#"{"type":"hello","token":"secret"}"#, &tx));
        let client_tx = {
            let s = shared.lock().unwrap();
            s.client.as_ref().unwrap().tx.clone()
        };
        // `ready` goes out first; the call must follow on the same queue, which is the only one
        // the connection thread reads.
        assert!(matches!(rx.recv_timeout(Duration::from_secs(1)), Ok(Message::Text(_))), "ready");
        drop(tx);
        client_tx.send(Message::text(r#"{"type":"call","id":1,"tool":"scripts_list"}"#.to_string())).unwrap();
        let Ok(Message::Text(text)) = rx.recv_timeout(Duration::from_secs(1)) else {
            panic!("the call never reached the connection's queue");
        };
        assert!(text.contains("scripts_list"), "{text}");
    }

    #[test]
    fn results_reach_the_waiting_call() {
        let shared = setup("t");
        let (tx, rx) = mpsc::channel();
        shared.lock().unwrap().replies.insert(7, tx);
        let (out, _out_rx) = mpsc::channel();
        assert!(handle_text(&shared, r#"{"type":"result","id":7,"ok":true,"data":{"scripts":[]}}"#, &out));
        assert_eq!(rx.recv_timeout(Duration::from_secs(1)).unwrap().unwrap(), json!({ "scripts": [] }));
        // An error result lands as an Err with the extension's message.
        let (tx2, rx2) = mpsc::channel();
        shared.lock().unwrap().replies.insert(8, tx2);
        assert!(handle_text(&shared, r#"{"type":"result","id":8,"ok":false,"error":{"code":404,"message":"Script 8 not found"}}"#, &out));
        assert_eq!(rx2.recv_timeout(Duration::from_secs(1)).unwrap().unwrap_err(), "Script 8 not found");
    }

    #[test]
    fn garbage_is_ignored_not_fatal() {
        let shared = setup("t");
        let (out, _rx) = mpsc::channel();
        assert!(handle_text(&shared, "not json at all", &out));
        assert!(handle_text(&shared, r#"{"type":"who-knows"}"#, &out));
    }

    /// The agent knows tab 2 as `list_tabs` printed it; the extension has to be told the page.
    #[test]
    fn a_tab_id_becomes_the_page_the_extension_can_find() {
        let page = "http://127.0.0.1:52957/_scratch/live.html";
        let params = tab_params(json!({ "tabId": 2, "limit": 5 }), |id| {
            (id == 2).then(|| page.to_string())
        })
        .unwrap();
        assert_eq!(params, json!({ "tabUrl": page, "limit": 5 }));
    }

    /// An id of ours read as an id of the extension would name a tab nobody asked about, so a
    /// call for a tab this browser does not have never leaves it.
    #[test]
    fn a_tab_id_we_do_not_know_never_reaches_the_extension() {
        assert_eq!(
            tab_params(json!({ "tabId": 99 }), |_| None).unwrap_err(),
            "Вкладка 99 не найдена",
        );
    }

    #[test]
    fn calls_that_name_no_tab_reach_the_extension_untouched() {
        let asked = std::cell::Cell::new(false);
        let untouched = json!({ "code": "// ==UserScript==" });
        let out = tab_params(untouched.clone(), |_| {
            asked.set(true);
            None
        })
        .unwrap();
        assert_eq!(out, untouched);
        assert!(!asked.get(), "a call without a tab must not look one up");
        // A tab named in a form the extension validates itself is left to it
        assert_eq!(tab_params(json!({ "tabId": "7" }), |_| None).unwrap(), json!({ "tabId": "7" }));
    }

    #[test]
    fn disconnect_closes_the_socket_and_tells_the_waiting_call() {
        let shared = setup("t");
        let (tx, rx) = mpsc::channel();
        shared.lock().unwrap().client = Some(Client {
            tx: tx.clone(),
            thread: std::thread::current().id(),
            tools: vec![],
            info: "Violentmonkey 2.50.0".into(),
        });
        let (rtx, rrx) = mpsc::channel();
        shared.lock().unwrap().replies.insert(3, rtx);

        assert!(cut(&shared), "there was a connection to end");
        // The close frame goes on the queue of the connection's own thread, which is what writes
        // it out: that is how the extension learns the connection is over.
        let Ok(Message::Close(Some(frame))) = rx.recv_timeout(Duration::from_secs(1)) else {
            panic!("no close frame reached the connection's queue");
        };
        assert_eq!(frame.code, tungstenite::protocol::frame::coding::CloseCode::Normal);
        assert_eq!(
            rrx.recv_timeout(Duration::from_secs(1)).unwrap().unwrap_err(),
            "Violentmonkey отключён",
        );
        assert!(shared.lock().unwrap().client.is_none());
        // A second press has nothing left to close.
        assert!(!cut(&shared));
    }
}

