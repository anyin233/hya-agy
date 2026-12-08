//! Render an OpenAI Chat Completions request as agy prompt text, and track which agy
//! conversation already holds which part of a transcript.
//!
//! Each round of a hya session repeats the whole transcript, while an agy conversation keeps
//! its history. A transcript is a list of atoms: the tool list, each system or user message,
//! each assistant text, each tool call and each tool result. A round continues the agy
//! conversation whose seen atoms are exactly the transcript's first atoms, and sends only the
//! rest. hya regroups earlier rounds (consecutive tool-only steps become one assistant message
//! with all calls before all results), so that leading part may be in any order.

use std::collections::HashMap;

use serde_json::{Map, Value, json};

/// agy truncates one user message at about 190 KB, so longer input goes in several turns.
pub const CHUNK_BYTES: usize = 120 * 1024;
/// Conversations remembered for continuation; the oldest is forgotten first.
const THREADS: usize = 32;

const PREAMBLE: &str = "\
You are the language model for hya, a separate coding agent. hya runs tools for you and \
shows your replies to its user. Your own Antigravity tools are disabled in this session: \
never call them, and do not try to read or change files yourself. Follow the system prompt \
and the conversation below as if they had been given to you directly.";

const ANSWER: &str = "\
Reply with the next assistant message only, as the required JSON object. `content` is the \
text for the user; it may be empty when you only call tools. `tool_calls` lists calls to the \
tools in <tools>, each with the tool `name` and its `arguments` as a JSON object encoded in a \
string; use an empty list to call none. hya runs the calls and sends their results in a \
later message.";

/// The structured reply agy must produce.
pub const REPLY_SCHEMA: &str = r#"{"type":"object","properties":{"content":{"type":"string"},"tool_calls":{"type":"array","items":{"type":"object","properties":{"name":{"type":"string"},"arguments":{"type":"string","description":"The tool arguments: a JSON object encoded as a string."}},"required":["name","arguments"]}}},"required":["content","tool_calls"]}"#;

/// One assistant tool call, as returned to hya.
#[derive(Clone, Debug, PartialEq)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

/// The atoms of a request's transcript, in order.
pub fn atoms(request: &Value) -> Result<Vec<String>, String> {
    let messages = request
        .get("messages")
        .and_then(Value::as_array)
        .ok_or("`messages` must be an array")?;
    let mut atoms = vec![tools(request.get("tools"))];
    for m in messages {
        message(m, &mut atoms)?;
    }
    Ok(atoms)
}

fn tools(tools: Option<&Value>) -> String {
    let list: Vec<String> = tools
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|t| t.get("function"))
        .map(|f| {
            canonical(&json!({
                "name": f.get("name"),
                "description": f.get("description"),
                "parameters": f.get("parameters"),
            }))
        })
        .collect();
    if list.is_empty() {
        "<tools>\n(none)\n</tools>".into()
    } else {
        format!("<tools>\n{}\n</tools>", list.join("\n"))
    }
}

fn message(m: &Value, out: &mut Vec<String>) -> Result<(), String> {
    let role = m
        .get("role")
        .and_then(Value::as_str)
        .ok_or("message without a `role`")?;
    let text = text(m.get("content"));
    match role {
        "system" | "developer" => out.push(format!("<system>\n{text}\n</system>")),
        "user" => out.push(format!("<user>\n{text}\n</user>")),
        "tool" => {
            let id = m.get("tool_call_id").and_then(Value::as_str).unwrap_or("");
            out.push(format!("<tool_result id=\"{id}\">\n{text}\n</tool_result>"));
        }
        "assistant" => {
            let s = |v: Option<&Value>| v.and_then(Value::as_str).unwrap_or("").to_string();
            let calls: Vec<ToolCall> = m
                .get("tool_calls")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|c| {
                    let f = c.get("function");
                    ToolCall {
                        id: s(c.get("id")),
                        name: s(f.and_then(|f| f.get("name"))),
                        arguments: s(f.and_then(|f| f.get("arguments"))),
                    }
                })
                .collect();
            out.extend(assistant(&text, &calls));
        }
        other => return Err(format!("unsupported message role `{other}`")),
    }
    Ok(())
}

/// The atoms of an assistant message. A reply from agy is recorded in this same form, so
/// hya's echo of it in a later round compares equal.
pub fn assistant(content: &str, calls: &[ToolCall]) -> Vec<String> {
    let text = (!content.is_empty()).then(|| format!("<assistant>\n{content}\n</assistant>"));
    text.into_iter()
        .chain(calls.iter().map(|c| {
            // hya re-serializes the arguments it parsed; compare them in one key order.
            let args = serde_json::from_str::<Value>(&c.arguments)
                .map_or_else(|_| c.arguments.clone(), |v| canonical(&v));
            format!(
                "<tool_call id=\"{}\" name=\"{}\">{args}</tool_call>",
                c.id, c.name
            )
        }))
        .collect()
}

fn text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .map(|p| match p.get("type").and_then(Value::as_str) {
                Some("text") => p.get("text").and_then(Value::as_str).unwrap_or("").into(),
                Some(kind) => format!("[{kind} omitted: the agy bridge passes text only]"),
                None => String::new(),
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// JSON with object keys sorted at every level.
fn canonical(v: &Value) -> String {
    fn sort(v: &Value) -> Value {
        match v {
            Value::Object(o) => {
                let mut keys: Vec<_> = o.keys().collect();
                keys.sort();
                Value::Object(
                    keys.into_iter()
                        .map(|k| (k.clone(), sort(&o[k])))
                        .collect::<Map<_, _>>(),
                )
            }
            Value::Array(a) => Value::Array(a.iter().map(sort).collect()),
            other => other.clone(),
        }
    }
    sort(v).to_string()
}

/// The user turns that send `atoms`: a whole transcript when `fresh`, otherwise the part an
/// existing conversation has not seen. Input longer than [`CHUNK_BYTES`] is split across turns.
pub fn turns(atoms: &[String], fresh: bool) -> Vec<String> {
    let body = atoms.join("\n\n");
    let head = if fresh {
        format!("{PREAMBLE}\n\n")
    } else {
        "New messages since your last reply:\n\n".into()
    };
    let chunks = split(&body, CHUNK_BYTES);
    let n = chunks.len();
    chunks
        .into_iter()
        .enumerate()
        .map(|(i, chunk)| {
            let head = if i == 0 { head.as_str() } else { "" };
            if n == 1 {
                format!("{head}{chunk}\n\n{ANSWER}")
            } else if i + 1 < n {
                format!(
                    "{head}[Input part {} of {n}. Do not answer yet: reply with content \"ok\" \
                     and no tool calls.]\n\n{chunk}",
                    i + 1
                )
            } else {
                format!("[Input part {n} of {n}.]\n\n{chunk}\n\n{ANSWER}")
            }
        })
        .collect()
}

/// Split at UTF-8 boundaries into pieces of at most `max` bytes.
fn split(s: &str, max: usize) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = s;
    while rest.len() > max {
        let mut at = max;
        while !rest.is_char_boundary(at) {
            at -= 1;
        }
        let (head, tail) = rest.split_at(at);
        out.push(head);
        rest = tail;
    }
    out.push(rest);
    out
}

/// An agy conversation and the atoms it has seen.
pub struct Thread {
    pub conversation: String,
    pub model: String,
    pub seen: Vec<String>,
    /// agy's usage totals for the conversation so far.
    pub usage: crate::agy::Usage,
}

#[derive(Default)]
pub struct Threads(Vec<Thread>);

impl Threads {
    /// Take the conversation that has seen the longest leading part of `atoms`, with the
    /// atoms after that part.
    pub fn take(&mut self, model: &str, atoms: &[String]) -> Option<(Thread, Vec<String>)> {
        let i = self
            .0
            .iter()
            .enumerate()
            .filter(|(_, t)| {
                let n = t.seen.len();
                t.model == model && n < atoms.len() && same_atoms(&atoms[..n], &t.seen)
            })
            .max_by_key(|(_, t)| t.seen.len())
            .map(|(i, _)| i)?;
        let thread = self.0.remove(i);
        let delta = atoms[thread.seen.len()..].to_vec();
        Some((thread, delta))
    }

    pub fn put(&mut self, thread: Thread) {
        if self.0.len() == THREADS {
            self.0.remove(0);
        }
        self.0.push(thread);
    }
}

/// Whether `a` and `b` hold the same atoms, in any order.
fn same_atoms(a: &[String], b: &[String]) -> bool {
    let mut count: HashMap<&str, isize> = HashMap::new();
    for x in a {
        *count.entry(x).or_default() += 1;
    }
    for x in b {
        *count.entry(x).or_default() -= 1;
    }
    count.values().all(|&n| n == 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(messages: Value) -> Value {
        json!({
            "model": "m",
            "messages": messages,
            "tools": [{"type": "function", "function": {"name": "read", "description": "Read a file",
                "parameters": {"type": "object", "properties": {"path": {"type": "string"}}}}}],
        })
    }

    fn call(id: &str, args: &str) -> ToolCall {
        ToolCall {
            id: id.into(),
            name: "read".into(),
            arguments: args.into(),
        }
    }

    fn wire(id: &str, args: &str) -> Value {
        json!({"id": id, "type": "function", "function": {"name": "read", "arguments": args}})
    }

    fn threads_with(seen: Vec<String>) -> Threads {
        let mut threads = Threads::default();
        threads.put(Thread {
            conversation: "c1".into(),
            model: "m".into(),
            seen,
            usage: Default::default(),
        });
        threads
    }

    #[test]
    fn hya_echo_of_a_reply_continues_the_conversation() {
        let mut seen = atoms(&request(json!([
            {"role": "system", "content": "be brief"},
            {"role": "user", "content": "read a.txt"},
        ])))
        .unwrap();
        // The model's arguments in its own key order; hya echoes them re-serialized.
        seen.extend(assistant(
            "",
            &[call("call_1", r#"{"path":"a.txt","limit":5}"#)],
        ));
        let mut threads = threads_with(seen);

        let next = atoms(&request(json!([
            {"role": "system", "content": "be brief"},
            {"role": "user", "content": "read a.txt"},
            {"role": "assistant", "content": null, "tool_calls": [wire("call_1", r#"{"limit":5,"path":"a.txt"}"#)]},
            {"role": "tool", "tool_call_id": "call_1", "content": "hello"},
        ])))
        .unwrap();
        assert!(threads.take("other-model", &next).is_none());
        let (thread, delta) = threads.take("m", &next).unwrap();
        assert_eq!(thread.conversation, "c1");
        assert_eq!(
            delta,
            ["<tool_result id=\"call_1\">\nhello\n</tool_result>"]
        );
        let turns = turns(&delta, false);
        assert_eq!(turns.len(), 1);
        assert!(turns[0].starts_with("New messages since your last reply:\n\n<tool_result"));
        assert!(
            threads.take("m", &next).is_none(),
            "a taken thread is not shared"
        );
    }

    #[test]
    fn regrouped_tool_steps_still_continue() {
        // Round 2 saw: user, call 1, result 1, then replied with call 2.
        let mut seen = atoms(&request(json!([
            {"role": "user", "content": "read a, then b"},
            {"role": "assistant", "content": null, "tool_calls": [wire("c1", "{\"path\":\"a\"}")]},
            {"role": "tool", "tool_call_id": "c1", "content": "A"},
        ])))
        .unwrap();
        seen.extend(assistant("", &[call("c2", "{\"path\":\"b\"}")]));
        let mut threads = threads_with(seen);
        // hya sends both tool-only steps as one assistant message, calls before results.
        let next = atoms(&request(json!([
            {"role": "user", "content": "read a, then b"},
            {"role": "assistant", "content": null, "tool_calls": [wire("c1", "{\"path\":\"a\"}"), wire("c2", "{\"path\":\"b\"}")]},
            {"role": "tool", "tool_call_id": "c1", "content": "A"},
            {"role": "tool", "tool_call_id": "c2", "content": "B"},
        ])))
        .unwrap();
        let (_, delta) = threads.take("m", &next).unwrap();
        assert_eq!(delta, ["<tool_result id=\"c2\">\nB\n</tool_result>"]);
    }

    #[test]
    fn seen_atoms_elsewhere_in_another_transcript_do_not_continue() {
        // A conversation that saw only "test" (the model replied with nothing).
        let mut threads =
            threads_with(atoms(&request(json!([{"role": "user", "content": "test"}]))).unwrap());
        let other = atoms(&request(json!([
            {"role": "user", "content": "staging only"},
            {"role": "assistant", "content": "Ok."},
            {"role": "user", "content": "test"},
        ])))
        .unwrap();
        assert!(threads.take("m", &other).is_none());
    }

    #[test]
    fn a_changed_transcript_starts_a_new_conversation() {
        let mut threads =
            threads_with(atoms(&request(json!([{"role": "user", "content": "one"}]))).unwrap());
        let b = atoms(&request(json!([
            {"role": "user", "content": "edited"},
            {"role": "user", "content": "two"},
        ])))
        .unwrap();
        assert!(threads.take("m", &b).is_none());
        let first = &turns(&b, true)[0];
        assert!(first.starts_with(PREAMBLE));
        assert!(first.contains("<tools>\n{\"description\":\"Read a file\""));
        assert!(first.ends_with(ANSWER));
    }

    #[test]
    fn long_input_is_split_into_turns_that_answer_once() {
        let big = "é".repeat(CHUNK_BYTES); // two bytes each: needs more than one chunk
        let it = atoms(&request(json!([{"role": "user", "content": big}]))).unwrap();
        let turns = turns(&it, true);
        assert_eq!(turns.len(), 3);
        assert!(turns.iter().all(|t| t.len() <= CHUNK_BYTES + 1024));
        assert!(turns[0].starts_with(PREAMBLE) && turns[0].contains("[Input part 1 of 3."));
        assert!(!turns[1].contains(ANSWER));
        assert!(turns[2].starts_with("[Input part 3 of 3.]") && turns[2].ends_with(ANSWER));
    }

    #[test]
    fn images_become_a_text_note() {
        let it = atoms(&request(json!([{"role": "user", "content": [
            {"type": "text", "text": "look"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}},
        ]}])))
        .unwrap();
        assert_eq!(
            it[1],
            "<user>\nlook\n[image_url omitted: the agy bridge passes text only]\n</user>"
        );
    }
}
