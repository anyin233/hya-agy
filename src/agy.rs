//! Run `agy -p` as a plain model: every agy tool denied, the prompt on stdin as stream-json
//! user turns, and the reply as structured output.

use std::path::PathBuf;
use std::process::Stdio;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

use crate::transcript::{REPLY_SCHEMA, ToolCall};

/// Deny rules for every agy action that reaches outside the conversation. Deny rules hold in
/// every agy mode, and print mode soft-denies anything else that would need approval.
const SETTINGS: &str = r#"{"permissions":{"deny":["command(*)","read_file(*)","write_file(*)","mcp(*)","read_url(*)","execute_url(*)"]}}"#;

pub struct Agy {
    pub program: PathBuf,
    /// Empty working directory for agy, so its workspace holds nothing.
    pub workdir: PathBuf,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Usage {
    pub input: u64,
    pub output: u64,
    pub thinking: u64,
    pub cache_read: u64,
}

impl Usage {
    /// The usage added since `earlier`, a total of the same conversation.
    pub fn since(&self, earlier: &Usage) -> Usage {
        Usage {
            input: self.input.saturating_sub(earlier.input),
            output: self.output.saturating_sub(earlier.output),
            thinking: self.thinking.saturating_sub(earlier.thinking),
            cache_read: self.cache_read.saturating_sub(earlier.cache_read),
        }
    }
}

#[derive(Debug, PartialEq)]
pub struct Reply {
    pub conversation: String,
    pub content: String,
    pub calls: Vec<ToolCall>,
    /// Totals over the whole agy conversation, not just this run.
    pub usage: Usage,
}

impl Agy {
    /// Send `turns` as consecutive user turns, continuing `conversation` when given.
    pub async fn complete(
        &self,
        model: &str,
        conversation: Option<&str>,
        turns: &[String],
    ) -> Result<Reply, String> {
        let mut cmd = Command::new(&self.program);
        cmd.args([
            "-p",
            "",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
        ])
        .args(["--disable-slash-commands", "--model", model])
        .args(["--settings", SETTINGS, "--json-schema", REPLY_SCHEMA]);
        if let Some(c) = conversation {
            cmd.args(["--conversation", c]);
        }
        let mut child = cmd
            .current_dir(&self.workdir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("cannot run {}: {e}", self.program.display()))?;
        let mut input = String::new();
        for t in turns {
            input.push_str(&json!({"event": "user", "message": {"content": t}}).to_string());
            input.push('\n');
        }
        let mut stdin = child.stdin.take().ok_or("agy stdin is not piped")?;
        let mut stderr = child.stderr.take().ok_or("agy stderr is not piped")?;
        let stdout = child.stdout.take().ok_or("agy stdout is not piped")?;
        let write = async move {
            stdin.write_all(input.as_bytes()).await?;
            stdin.shutdown().await
        };
        let read_err = async move {
            let mut s = String::new();
            stderr.read_to_string(&mut s).await.map(|_| s)
        };
        let read_out = async move {
            let mut results = Vec::new();
            let mut lines = BufReader::new(stdout).lines();
            while let Some(line) = lines.next_line().await? {
                if let Ok(mut v) = serde_json::from_str::<Value>(&line)
                    && v.get("event").and_then(Value::as_str) == Some("result")
                {
                    results.push(v["result"].take());
                }
            }
            Ok::<_, std::io::Error>(results)
        };
        let (written, err, results) = tokio::join!(write, read_err, read_out);
        let status = child.wait().await.map_err(|e| format!("agy: {e}"))?;
        let err = err.unwrap_or_default();
        let results = results.map_err(|e| format!("reading agy output: {e}"))?;
        // One result per turn; an earlier turn's failure invalidates the answer.
        if let Some(failed) = results.iter().find(|r| !succeeded(r)) {
            return parse(failed);
        }
        match results.last() {
            Some(last) if results.len() == turns.len() => parse(last),
            _ => Err(format!(
                "agy exited with {status} after {} of {} turns{}{}",
                results.len(),
                turns.len(),
                written
                    .err()
                    .map(|e| format!(" (writing its input: {e})"))
                    .unwrap_or_default(),
                tail(&err)
            )),
        }
    }

    /// `agy models`: one `id<TAB>name` row per model.
    pub async fn models(&self) -> Result<Vec<(String, String)>, String> {
        let out = Command::new(&self.program)
            .arg("models")
            .current_dir(&self.workdir)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output()
            .await
            .map_err(|e| format!("cannot run {}: {e}", self.program.display()))?;
        if !out.status.success() {
            return Err(format!(
                "agy models exited with {}{}",
                out.status,
                tail(&String::from_utf8_lossy(&out.stderr))
            ));
        }
        Ok(String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|l| l.split_once('\t'))
            .map(|(id, name)| (id.trim().to_string(), name.trim().to_string()))
            .filter(|(id, _)| !id.is_empty())
            .collect())
    }
}

/// Last lines of agy's stderr, for an error message.
fn tail(stderr: &str) -> String {
    let lines: Vec<&str> = stderr.trim().lines().collect();
    if lines.is_empty() {
        return String::new();
    }
    format!(": {}", lines[lines.len().saturating_sub(5)..].join("\n"))
}

fn succeeded(r: &Value) -> bool {
    r.get("status").and_then(Value::as_str) == Some("SUCCESS")
}

/// Read a `result` event.
fn parse(r: &Value) -> Result<Reply, String> {
    let s = |v: Option<&Value>| v.and_then(Value::as_str).unwrap_or("").to_string();
    if !succeeded(r) {
        let error = r.get("error").map_or_else(String::new, |e| {
            e.as_str().map_or_else(|| e.to_string(), str::to_string)
        });
        return Err(format!("agy failed: {error}"));
    }
    let out = r
        .get("structured_output")
        .filter(|o| o.is_object())
        .ok_or("agy returned no structured output")?;
    let conversation = s(r.get("conversation_id"));
    if conversation.is_empty() {
        return Err("agy returned no conversation id".into());
    }
    let calls = out
        .get("tool_calls")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|c| ToolCall {
            id: format!("call_{}", uuid::Uuid::new_v4().simple()),
            name: s(c.get("name")),
            // hya echoes a call without arguments as `{}`.
            arguments: Some(s(c.get("arguments")))
                .filter(|a| !a.trim().is_empty())
                .unwrap_or_else(|| "{}".into()),
        })
        .collect();
    let u = r.get("usage");
    let n = |k: &str| {
        u.and_then(|u| u.get(k))
            .and_then(Value::as_u64)
            .unwrap_or(0)
    };
    Ok(Reply {
        conversation,
        content: s(out.get("content")),
        calls,
        usage: Usage {
            input: n("input_tokens"),
            output: n("output_tokens"),
            thinking: n("thinking_tokens"),
            cache_read: n("cache_read_tokens"),
        },
    })
}

/// A new empty directory for agy to run in. It is created here, private to this user, so no
/// one else can plant agy settings or rules in it.
pub fn workdir() -> Result<PathBuf, String> {
    use std::os::unix::fs::DirBuilderExt;
    let dir = std::env::temp_dir().join(format!("hya-agy-{}", uuid::Uuid::new_v4().simple()));
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&dir)
        .map_err(|e| format!("creating {}: {e}", dir.display()))?;
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_structured_result() {
        let r = json!({
            "conversation_id": "c1", "status": "SUCCESS",
            "structured_output": {"content": "", "tool_calls": [{"name": "read", "arguments": "{\"path\":\"a\"}"}]},
            "usage": {"input_tokens": 2192, "output_tokens": 10, "thinking_tokens": 8, "cache_read_tokens": 9912},
        });
        let reply = parse(&r).unwrap();
        assert_eq!(reply.conversation, "c1");
        assert_eq!(reply.calls.len(), 1);
        assert_eq!(reply.calls[0].name, "read");
        assert!(reply.calls[0].id.starts_with("call_"));
        assert_eq!(
            reply.usage,
            Usage {
                input: 2192,
                output: 10,
                thinking: 8,
                cache_read: 9912
            }
        );
    }

    fn script(body: &str) -> Agy {
        use std::os::unix::fs::PermissionsExt;
        let dir = workdir().unwrap();
        let program = dir.join("agy");
        std::fs::write(&program, format!("#!/bin/sh\ncat >/dev/null\n{body}\n")).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        Agy {
            program,
            workdir: dir,
        }
    }

    const OK: &str = r#"echo '{"event":"result","result":{"conversation_id":"c","status":"SUCCESS","structured_output":{"content":"ok","tool_calls":[]}}}'"#;

    #[tokio::test]
    async fn a_chunked_run_needs_every_turn_to_succeed() {
        let turns = ["part 1".to_string(), "part 2".to_string()];
        let error = r#"echo '{"event":"result","result":{"status":"ERROR","error":"boom"}}'"#;
        for (body, expect) in [
            (format!("{OK}\nexit 1"), Err("after 1 of 2 turns")),
            (format!("{error}\n{OK}"), Err("agy failed: boom")),
            (format!("{OK}\n{OK}"), Ok("ok")),
        ] {
            let agy = script(&body);
            let got = agy.complete("m", None, &turns).await;
            std::fs::remove_dir_all(&agy.workdir).unwrap();
            match (got, expect) {
                (Ok(r), Ok(content)) => assert_eq!(r.content, content),
                (Err(e), Err(part)) => assert!(e.contains(part), "{e}"),
                (got, _) => panic!("{body}: {got:?}"),
            }
        }
    }

    #[test]
    fn reports_a_failed_run() {
        let r = json!({"status": "ERROR", "error": "quota exhausted"});
        assert_eq!(parse(&r).unwrap_err(), "agy failed: quota exhausted");
    }
}
