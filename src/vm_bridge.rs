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
/// The bridge tries this port first, then walks up a little; the extension's stored connection
/// breaks when the port changes, but the connect link in the settings page always has the real one.
const BASE_PORT: u16 = 29527;
const PORT_ATTEMPTS: u16 = 10;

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
        }))
    })
    .clone()
}

/// Starts listening on loopback (walking up from [`BASE_PORT`] when it is taken) and serves the
/// bridge until the process exits. Returns the address it actually bound.
pub fn serve(token: String) -> std::io::Result<SocketAddr> {
    let shared = shared(token);
    let host = IpAddr::from([127, 0, 0, 1]);
    let mut last_err = None;
    let listener = (0..PORT_ATTEMPTS)
        .find_map(|i| TcpListener::bind(SocketAddr::new(host, BASE_PORT + i)).ok())
        .ok_or_else(|| last_err.take().unwrap_or_else(|| std::io::Error::other("все порты моста заняты")))?;
    let bound = listener.local_addr()?;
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
pub fn connect_url() -> Option<String> {
    let shared = SHARED.get()?;
    let s = shared.lock().unwrap();
    let bound = s.bound?;
    Some(format!("https://violentmonkey.github.io/mcp_connect?port={}&token={}", bound.port(), s.token))
}

/// Calls one of the extension's tools and waits for its result.
pub fn call(tool: &str, params: Value) -> Result<Value, String> {
    let shared = SHARED.get().ok_or("Мост Violentmonkey ещё не запущен")?;
    let (tx, rx) = mpsc::channel();
    let id;
    let outgoing = {
        let mut s = shared.lock().unwrap();
        let client = s.client.as_mut().ok_or_else(|| {
            "Violentmonkey не подключён к мосту. Откройте настройки → MCP → «Открыть подключение» и подтвердите в открывшейся вкладке.".to_string()
        })?;
        s.next_id += 1;
        id = s.next_id;
        s.replies.insert(id, tx);
        let text = Message::text(json!({ "type": "call", "id": id, "tool": tool, "params": params }).to_string());
        client.tx.send(text).map_err(|_| "Violentmonkey отключился".to_string())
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
pub fn disconnect() {
    if let Some(shared) = SHARED.get() {
        let mut s = shared.lock().unwrap();
        s.client = None;
        for (_, tx) in s.replies.drain() {
            let _ = tx.send(Err("Violentmonkey отключён".to_string()));
        }
    }
}

/// Whether an extension is currently connected to the bridge.
pub fn connected() -> bool {
    SHARED.get().is_some_and(|s| s.lock().unwrap().client.is_some())
}

/// What the connection thread does per incoming text frame. Split out for tests.
fn handle_text(shared: &Arc<Mutex<Shared>>, text: &str, outgoing: &mpsc::Sender<Message>, hello_seen: &mut bool) -> bool {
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
            let tools = msg.get("tools").and_then(Value::as_array).map(|a| {
                a.iter().filter_map(Value::as_str).map(str::to_string).collect()
            }).unwrap_or_default();
            let info = msg.get("client").and_then(|c| {
                Some(format!(
                    "{} {}",
                    c.get("name")?.as_str()?,
                    c.get("version")?.as_str()?
                ))
            }).unwrap_or_else(|| "Violentmonkey".to_string());
            let (tx, rx) = mpsc::channel();
            if let Ok(ready) = serde_json::to_string(&json!({ "type": "ready" })) {
                let _ = outgoing.send(Message::text(ready));
            }
            let mut s = shared.lock().unwrap();
            // A previous connection's slot dies with its thread; drop it so replies to the old
            // calls fail instead of hanging.
            s.client = Some(Client { tx, thread: std::thread::current().id(), tools, info });
            // The reader side is consumed by this connection's own send loop.
            std::mem::forget(rx);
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
    let mut sock = match tungstenite::accept(stream) {
        Ok(sock) => sock,
        Err(e) => {
            log_handshake(&e);
            return;
        }
    };
    let (out_tx, out_rx) = mpsc::channel::<Message>();
    let mut hello_seen = false;
    let me = std::thread::current().id();
    loop {
        while let Ok(msg) = out_rx.try_recv() {
            if sock.send(msg).is_err() {
                return cleanup(&shared, me);
            }
        }
        match sock.read() {
            Ok(Message::Text(t)) => {
                if !handle_text(&shared, &t, &out_tx, &mut hello_seen) {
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
    }
    for (_, tx) in s.replies.drain() {
        let _ = tx.send(Err("Violentmonkey отключился".to_string()));
    }
}

fn log_handshake(e: &tungstenite::Error) {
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
        }))
    }

    #[test]
    fn hello_with_the_right_token_registers_the_client() {
        let shared = setup("secret");
        let (tx, _rx) = mpsc::channel();
        let mut hello = false;
        assert!(handle_text(&shared, r#"{"type":"hello","protocol":1,"token":"secret","client":{"name":"Violentmonkey","version":"2.50.0"},"tools":["scripts_list"]}"#, &tx, &mut hello));
        let s = shared.lock().unwrap();
        let client = s.client.as_ref().unwrap();
        assert_eq!(client.tools, vec!["scripts_list".to_string()]);
        assert_eq!(client.info, "Violentmonkey 2.50.0");
    }

    #[test]
    fn hello_with_the_wrong_token_closes_the_connection() {
        let shared = setup("secret");
        let (tx, _rx) = mpsc::channel();
        let mut hello = false;
        assert!(!handle_text(&shared, r#"{"type":"hello","token":"nope"}"#, &tx, &mut hello));
        assert!(shared.lock().unwrap().client.is_none());
    }

    #[test]
    fn results_reach_the_waiting_call() {
        let shared = setup("t");
        let (tx, rx) = mpsc::channel();
        shared.lock().unwrap().replies.insert(7, tx);
        let (out, _out_rx) = mpsc::channel();
        let mut hello = false;
        assert!(handle_text(&shared, r#"{"type":"result","id":7,"ok":true,"data":{"scripts":[]}}"#, &out, &mut hello));
        assert_eq!(rx.recv_timeout(Duration::from_secs(1)).unwrap().unwrap(), json!({ "scripts": [] }));
        // An error result lands as an Err with the extension's message.
        let (tx2, rx2) = mpsc::channel();
        shared.lock().unwrap().replies.insert(8, tx2);
        assert!(handle_text(&shared, r#"{"type":"result","id":8,"ok":false,"error":{"code":404,"message":"Script 8 not found"}}"#, &out, &mut hello));
        assert_eq!(rx2.recv_timeout(Duration::from_secs(1)).unwrap().unwrap_err(), "Script 8 not found");
    }

    #[test]
    fn garbage_is_ignored_not_fatal() {
        let shared = setup("t");
        let (out, _rx) = mpsc::channel();
        let mut hello = false;
        assert!(handle_text(&shared, "not json at all", &out, &mut hello));
        assert!(handle_text(&shared, r#"{"type":"who-knows"}"#, &out, &mut hello));
    }
}
