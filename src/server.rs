//! A loopback OpenAI Chat Completions endpoint backed by agy, for hya's `openai` provider kind.

use std::convert::Infallible;
use std::pin::Pin;
use std::sync::{Arc, Mutex, PoisonError};
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use http_body::{Body, Frame};
use http_body_util::{BodyExt, Full, combinators::BoxBody};
use hyper::body::Incoming;
use hyper::{Method, Request, Response, StatusCode, header};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::task::JoinSet;

use crate::agy::{Agy, Reply, Usage};
use crate::transcript::{self, Thread, Threads};

/// SSE comments sent while agy works: hya waits at most five minutes between reads.
const HEARTBEAT: Duration = Duration::from_secs(15);

type Resp = Response<BoxBody<Bytes, Infallible>>;

pub struct Bridge {
    pub agy: Agy,
    /// Bearer token callers must send, when configured.
    pub api_key: Option<String>,
    pub threads: Mutex<Threads>,
}

/// Serve `listener` until `stop` resolves; dropping the connection set ends open requests.
pub async fn serve(listener: TcpListener, bridge: Arc<Bridge>, stop: impl Future<Output = ()>) {
    let mut conns = JoinSet::new();
    tokio::pin!(stop);
    loop {
        tokio::select! {
            () = &mut stop => return,
            Some(_) = conns.join_next(), if !conns.is_empty() => {}
            accepted = listener.accept() => {
                let Ok((stream, _)) = accepted else { continue };
                let bridge = Arc::clone(&bridge);
                conns.spawn(async move {
                    let service = hyper::service::service_fn(move |req| {
                        let bridge = Arc::clone(&bridge);
                        async move { Ok::<_, Infallible>(route(&bridge, req).await) }
                    });
                    // A client that hangs up mid-request is not an error for the bridge.
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        }
    }
}

async fn route(bridge: &Arc<Bridge>, req: Request<Incoming>) -> Resp {
    if let Some(key) = &bridge.api_key {
        let sent = req
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "));
        if sent != Some(key.as_str()) {
            return error(StatusCode::UNAUTHORIZED, "missing or wrong API key");
        }
    }
    let path = req.uri().path().trim_end_matches('/').to_string();
    match (req.method(), path.as_str()) {
        (&Method::GET, "/v1/models") => models(bridge).await,
        (&Method::POST, "/v1/chat/completions") => {
            let body = match req.into_body().collect().await {
                Ok(b) => b.to_bytes(),
                Err(e) => return error(StatusCode::BAD_REQUEST, &format!("reading body: {e}")),
            };
            match serde_json::from_slice::<Value>(&body) {
                Ok(v) => chat(bridge, v),
                Err(e) => error(StatusCode::BAD_REQUEST, &format!("invalid JSON: {e}")),
            }
        }
        _ => error(StatusCode::NOT_FOUND, "not found"),
    }
}

async fn models(bridge: &Bridge) -> Resp {
    match bridge.agy.models().await {
        Ok(list) => {
            let data: Vec<Value> = list
                .into_iter()
                .map(|(id, name)| {
                    json!({"id": id, "object": "model", "owned_by": "agy", "name": name,
                           "tools": true, "image_input": false})
                })
                .collect();
            full(StatusCode::OK, json!({"object": "list", "data": data}))
        }
        Err(e) => error(StatusCode::BAD_GATEWAY, &e),
    }
}

fn chat(bridge: &Arc<Bridge>, request: Value) -> Resp {
    let Some(model) = request
        .get("model")
        .and_then(Value::as_str)
        .map(str::to_string)
    else {
        return error(StatusCode::BAD_REQUEST, "`model` must be a string");
    };
    let atoms = match transcript::atoms(&request) {
        Ok(atoms) => atoms,
        Err(e) => return error(StatusCode::BAD_REQUEST, &e),
    };
    let (tx, rx) = mpsc::channel(16);
    let bridge = Arc::clone(bridge);
    tokio::spawn(async move {
        let taken = lock(&bridge.threads).take(&model, &atoms);
        let (conversation, earlier, turns) = match taken {
            Some((t, delta)) => (
                Some(t.conversation),
                t.usage,
                transcript::turns(&delta, false),
            ),
            None => (None, Usage::default(), transcript::turns(&atoms, true)),
        };
        let run = bridge.agy.complete(&model, conversation.as_deref(), &turns);
        tokio::pin!(run);
        let mut beat = tokio::time::interval(HEARTBEAT);
        let result = loop {
            tokio::select! {
                // hya hung up: dropping the run kills agy.
                () = tx.closed() => return,
                _ = beat.tick() => {
                    // A reader that stopped reading must not block agy's run.
                    let _ = tx.try_send(Bytes::from_static(b": agy is working\n\n"));
                }
                r = &mut run => break r,
            }
        };
        let events = match result {
            Ok(reply) => {
                let mut seen = atoms;
                seen.extend(transcript::assistant(&reply.content, &reply.calls));
                let usage = reply.usage.since(&earlier);
                lock(&bridge.threads).put(Thread {
                    conversation: reply.conversation.clone(),
                    model: model.clone(),
                    seen,
                    usage: reply.usage.clone(),
                });
                chunks(&model, &reply, &usage)
            }
            Err(e) => vec![json!({"error": {"message": e, "type": "agy_error"}})],
        };
        for e in events {
            if tx
                .send(Bytes::from(format!("data: {e}\n\n")))
                .await
                .is_err()
            {
                return;
            }
        }
        let _ = tx.send(Bytes::from_static(b"data: [DONE]\n\n")).await;
    });
    Response::builder()
        .header(header::CONTENT_TYPE, "text/event-stream")
        .header(header::CACHE_CONTROL, "no-cache")
        .body(Sse(rx).boxed())
        .unwrap_or_else(|e| error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()))
}

/// The reply as Chat Completions stream chunks.
fn chunks(model: &str, reply: &Reply, u: &Usage) -> Vec<Value> {
    let id = format!("chatcmpl-{}", reply.conversation);
    let chunk = |delta: Value, finish: Value| {
        json!({"id": id, "object": "chat.completion.chunk", "model": model,
               "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]})
    };
    let mut out = vec![chunk(json!({"role": "assistant"}), Value::Null)];
    if !reply.content.is_empty() {
        out.push(chunk(json!({"content": reply.content}), Value::Null));
    }
    for (i, c) in reply.calls.iter().enumerate() {
        out.push(chunk(
            json!({"tool_calls": [{"index": i, "id": c.id, "type": "function",
                   "function": {"name": c.name, "arguments": c.arguments}}]}),
            Value::Null,
        ));
    }
    let finish = if reply.calls.is_empty() {
        "stop"
    } else {
        "tool_calls"
    };
    out.push(chunk(json!({}), json!(finish)));
    out.push(
        json!({"id": id, "object": "chat.completion.chunk", "model": model, "choices": [],
        "usage": {
            "prompt_tokens": u.input + u.cache_read,
            "completion_tokens": u.output,
            "total_tokens": u.input + u.cache_read + u.output,
            "prompt_tokens_details": {"cached_tokens": u.cache_read},
            "completion_tokens_details": {"reasoning_tokens": u.thinking},
        }}),
    );
    out
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn full(status: StatusCode, body: Value) -> Resp {
    let mut r = Response::new(Full::new(Bytes::from(body.to_string())).boxed());
    *r.status_mut() = status;
    r.headers_mut().insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/json"),
    );
    r
}

fn error(status: StatusCode, message: &str) -> Resp {
    full(
        status,
        json!({"error": {"message": message, "type": "agy_bridge_error"}}),
    )
}

/// A streaming body fed by the request task.
struct Sse(mpsc::Receiver<Bytes>);

impl Body for Sse {
    type Data = Bytes;
    type Error = Infallible;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
        self.0.poll_recv(cx).map(|b| b.map(|b| Ok(Frame::data(b))))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// A stand-in agy that logs its arguments and stdin and always calls `read`.
    fn fake_agy(dir: &std::path::Path) -> PathBuf {
        let script = dir.join("agy");
        let log = dir.join("log");
        std::fs::write(
            &script,
            format!(
                r#"#!/bin/sh
if [ "$1" = models ]; then printf 'gemini-x\tGemini X\nnoise line\n'; exit 0; fi
echo "ARGS $*" >> {log}
cat >> {log}
echo '{{"event":"step_update"}}'
echo '{{"event":"result","result":{{"conversation_id":"c1","status":"SUCCESS","structured_output":{{"content":"","tool_calls":[{{"name":"read","arguments":"{{\"path\":\"a\"}}"}}]}},"usage":{{"input_tokens":5,"output_tokens":2,"thinking_tokens":1,"cache_read_tokens":3}}}}}}'
"#,
                log = log.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        script
    }

    async fn http(addr: std::net::SocketAddr, head: &str, body: &str) -> String {
        let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
        let req = format!(
            "{head} HTTP/1.0\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        s.write_all(req.as_bytes()).await.unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        out
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn serves_chat_rounds_through_agy() {
        let dir = std::env::temp_dir().join(format!("hya-agy-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let bridge = Arc::new(Bridge {
            agy: Agy {
                program: fake_agy(&dir),
                workdir: dir.clone(),
            },
            api_key: Some("k".into()),
            threads: Mutex::default(),
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(serve(listener, bridge, std::future::pending()));

        let unauthorized = http(addr, "GET /v1/models", "").await;
        assert!(unauthorized.starts_with("HTTP/1.0 401"), "{unauthorized}");
        let models = http(
            addr,
            "GET /v1/models HTTP/1.0\r\nAuthorization: Bearer k\r\nX: y",
            "",
        )
        .await;
        assert!(
            models.contains(r#""id":"gemini-x""#) && !models.contains("noise"),
            "{models}"
        );

        let first = json!({"model": "gemini-x", "stream": true, "messages": [{"role": "user", "content": "read a"}]});
        let post = "POST /v1/chat/completions HTTP/1.0\r\nAuthorization: Bearer k\r\nX: y";
        let sse = http(addr, post, &first.to_string()).await;
        assert!(sse.contains("text/event-stream"), "{sse}");
        assert!(sse.contains(r#""finish_reason":"tool_calls""#), "{sse}");
        assert!(
            sse.contains(r#""prompt_tokens":8"#) && sse.contains(r#""cached_tokens":3"#),
            "{sse}"
        );
        assert!(sse.trim_end().ends_with("data: [DONE]"), "{sse}");
        let data: Vec<Value> = sse
            .lines()
            .filter_map(|l| l.strip_prefix("data: "))
            .filter_map(|d| serde_json::from_str(d).ok())
            .collect();
        let call = data
            .iter()
            .find_map(|c| c.pointer("/choices/0/delta/tool_calls/0"))
            .unwrap()
            .clone();
        assert_eq!(call["function"]["arguments"], "{\"path\":\"a\"}");

        // hya's next round repeats the transcript with the call and its result.
        let second = json!({"model": "gemini-x", "stream": true, "messages": [
            {"role": "user", "content": "read a"},
            {"role": "assistant", "content": null, "tool_calls": [call]},
            {"role": "tool", "tool_call_id": call["id"], "content": "file body"},
        ]});
        let sse = http(addr, post, &second.to_string()).await;
        // The fake reports the same conversation totals again: nothing new to bill.
        assert!(
            sse.contains(r#""prompt_tokens":0"#) && sse.contains(r#""completion_tokens":0"#),
            "{sse}"
        );
        let log = std::fs::read_to_string(dir.join("log")).unwrap();
        let runs: Vec<&str> = log.split("ARGS ").skip(1).collect();
        assert_eq!(runs.len(), 2);
        assert!(!runs[0].contains("--conversation") && runs[0].contains("read_file(*)"));
        assert!(runs[0].contains(
            r#"{"event":"user","message":{"content":"You are the language model for hya"#
        ));
        assert!(runs[1].contains("--conversation c1"), "{}", runs[1]);
        assert!(
            runs[1].contains("New messages since your last reply") && runs[1].contains("file body")
        );
        assert!(
            !runs[1].contains("read a"),
            "only new messages are sent: {}",
            runs[1]
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
