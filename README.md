# hya-agy

Gemini and the other Antigravity models for [hya](https://github.com/chrono-foundry/hya), through the `agy` CLI. Use your Antigravity sign-in as a hya provider, without a Gemini API key.

hya-agy is a native ABI v3 bundle (`anyin233/agy`) for hya 0.60.0 or newer on `x86_64-unknown-linux-gnu`.

## How it works

The bundle runs a service in the hya server that serves an OpenAI Chat Completions endpoint on a loopback port. In hya, you add a provider of kind `openai` that points at that endpoint. For each model round, the bridge runs `agy -p`:

- **agy is only the model.** Every agy tool is denied (shell commands, file reads and writes, MCP, web), and agy runs in an empty directory. The model calls hya's tools instead, and hya runs them under its own permissions.
- **Structured replies.** The transcript goes to agy on stdin. agy replies through `--json-schema` with text and tool calls, which the bridge streams back to hya.
- **One agy conversation per hya session.** Later rounds continue the same agy conversation with `--conversation` and send only the new messages, such as tool results. If the transcript changes in a way that doesn't extend what agy has seen (compaction, an edit, a rewind, another model), the next round starts a new agy conversation with the whole transcript.
- **Large input.** agy truncates a single message at about 190 KB, so longer input is sent as several turns.

Limits:

- Replies arrive all at once at the end of a round, not as streamed text.
- Images are replaced with a text note.
- hya's reasoning effort setting is ignored. Pick the effort through the model ID, such as `gemini-4-neon-high`.
- Each round includes agy's own system prompt, about 12k tokens, mostly served from agy's cache.

hya-agy is a community bundle, not part of hya. It drives agy's documented headless mode (`agy -p`) with your own sign-in. It never reads, copies or reuses Antigravity credentials. Your use of Antigravity stays under Google's terms for it, and you carry the account risk of automated use.

## Install

Requires `agy`, signed in (`agy` once interactively).

```sh
hya bundle registry add anyin233-agy https://raw.githubusercontent.com/anyin233/hya-agy/main/registry
hya bundle install --registry anyin233-agy anyin233/agy -y
```

Or install a downloaded release archive directly:

```sh
hya bundle install -y ./anyin233-agy-0.1.0-x86_64-unknown-linux-gnu.hyabundle
```

The bundle installs at trust tier `local` and needs no tool plane. Restart the hya server after installing or upgrading (`hya server restart`), so the new service takes the port.

## Configure

Add the provider to `models.toml` (beside `config.toml`, normally `~/.config/hya/models.toml`):

```toml
schema_version = 1

[providers.agy]
kind = "openai"
base_url = "http://127.0.0.1:47811/v1"

# Optional, but list the models you use: hya discovers models when it starts,
# which can be before the bridge is listening.
[[providers.agy.models]]
id = "gemini-4-neon-high"

[[providers.agy.models]]
id = "gemini-4-carbon-medium"
```

`agy models` lists the model IDs. With the hya server running, `hya model list --refresh` also discovers them from the bridge.

Then select a model, for example `hya --model agy/gemini-4-neon-high`, or `/model` in the TUI.

The bundle's own settings are optional. Put them in `~/.config/hya/bundles/anyin233/agy.toml` (see [`bundle/config.example.toml`](bundle/config.example.toml)). They are read when the service starts, so restart the hya server after a change.

| Key | Default | Meaning |
| --- | --- | --- |
| `listen` | `127.0.0.1:47811` | Address of the endpoint. Must be a loopback address. Keep `base_url` in `models.toml` in sync. |
| `agy` | `agy` | The agy executable. Use an absolute path when the hya server's `PATH` lacks it, as under a systemd user unit. |
| `api_key` | none | When set, requests must send `Authorization: Bearer <api_key>`. Set the same key on the provider (`hya auth login agy --api-key-stdin`). Use it on machines shared with other users, since anyone who can reach the loopback port could otherwise use your agy account. |

## Troubleshooting

- **`unknown provider for model: agy/...`**: hya found no models for the provider. List the models in `models.toml` as shown above.
- **Connection refused**: the bridge runs inside a hya process with the bundle enabled. `hya server status` shows whether a server is running. If two hya processes run, the first to start owns the port and serves both.
- **Errors from agy** (unknown model, sign-in, quota) appear as provider errors in hya, with agy's message.
- agy keeps every conversation the bridge starts. Remove old ones with `agy conversations clean`.

## Build

```sh
./scripts/fetch-sdk.sh       # the hya ABI v3 Rust SDK from the hya release
cargo test
./scripts/package.sh         # dist/anyin233-agy-<version>-<target>.hyabundle
```
