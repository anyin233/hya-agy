# hya-agy

Gemini and the other Antigravity models for [hya](https://github.com/chrono-foundry/hya), through the `agy` CLI. Use your Antigravity sign-in as a hya provider, without a Gemini API key.

hya-agy is a process provider bundle (`anyin233/agy`) for hya 0.60.0 or newer. It adds the provider kind `agy`.

## How it works

The bundle runs `agy acp`, agy's [Agent Client Protocol](https://agentclientprotocol.com) server, and drives it as a client:

- **One agy session per hya session.** hya's system prompt goes to agy as an addition to agy's own. Replies, thinking included, stream back to hya as they arrive.
- **hya runs the tools.** hya's tools reach agy as an MCP server. When the model calls one, the hya round ends with that tool call, and hya runs it under its own permissions. The result goes back to agy in the next round, and the same agy turn goes on.
- **agy's own tools are off.** A workspace hook makes agy ask before every tool, and the bridge denies all but hya's. agy runs in a private, empty directory.
- **Continuation.** A new user message continues the agy session. If the transcript changes in a way that doesn't extend what agy has seen (compaction, an edit, a rewind, another model or effort), the next round starts a new agy session from the whole transcript. agy truncates a single prompt at about 190 KB, so longer input is sent as several prompts.

Limits:

- Images in user messages reach the model; images in tool results don't.
- hya's reasoning effort maps to agy's thought level: low, medium, high (agy's default) or xhigh. `off` and `minimal` become low, `max` becomes xhigh.
- Usage is reported for the whole agy turn, on its last round.
- agy waits at most 3 minutes for a hya tool result. When a tool takes longer (a long command, or a permission prompt left open), the next round starts a new agy session from the transcript.

hya-agy is a community bundle, not part of hya. It drives agy's documented ACP mode with your own sign-in. It never reads, copies or reuses Antigravity credentials. Your use of Antigravity stays under Google's terms for it, and you carry the account risk of automated use.

## Install

Requires `agy`, signed in (`agy` once interactively), and [Bun](https://bun.sh) on the hya server's `PATH`.

```sh
hya bundle registry add anyin233-agy https://raw.githubusercontent.com/anyin233/hya-agy/main/registry
hya bundle install --registry anyin233-agy anyin233/agy -y
```

Or install a downloaded release archive directly:

```sh
hya bundle install -y ./anyin233-agy-0.2.0-any.hyabundle
```

The bundle installs at trust tier `local`. Restart the hya server after installing or upgrading (`hya server restart`).

Upgrading from 0.1.0: remove the `kind = "openai"` provider that pointed at `http://127.0.0.1:47811/v1` and configure the provider as below. The bridge no longer listens on a port.

## Configure

Add the provider to `models.toml` (beside `config.toml`, normally `~/.config/hya/models.toml`):

```toml
schema_version = 1

[providers.agy]
kind = "agy"
base_url = "http://agy.invalid" # unused; hya requires an http(s) URL
```

hya discovers the models from `agy models`: `hya model list` shows them as `agy/gemini-4-neon`, `agy/gemini-4-carbon` and so on. Select one with `hya --model agy/gemini-4-neon`, or `/model` in the TUI, and pick the effort as for any other model.

`hya exec` does not discover models itself. Run `hya model list` once after configuring the provider, or list the models you use:

```toml
[[providers.agy.models]]
id = "gemini-4-neon"
```

The bundle's own settings are optional. Put them in `~/.config/hya/bundles/anyin233/agy.toml` (see [`bundle/config.example.toml`](bundle/config.example.toml)).

| Key | Default | Meaning |
| --- | --- | --- |
| `agy` | `agy` | The agy executable. Use an absolute path when the hya server's `PATH` lacks it, as under a systemd user unit. |

## Troubleshooting

- **`unknown provider for model: agy/...`**: hya has not discovered the models yet. Run `hya model list`, or list the models in `models.toml` as shown above.
- **No `agy/...` models**: `agy models` failed, or `agy` is not on the hya server's `PATH`. Run `agy models` in the same environment to see why.
- **Errors from agy** (unknown model, sign-in, quota) appear as provider errors in hya, with agy's message.
- **A failed model request** fails the turn with its HTTP status, such as `agy: INVALID_ARGUMENT (code 400): …`. agy ends such a turn as if the model had replied with the error text, so the bridge recognizes it: the text starts with `⚠ <STATUS> (code <N>):` and agy reports no token usage. 429 and 5xx errors are retried like those of any other provider.
- **Tool schemas**: Gemini rejects a request when any tool parameter array has no `items`, so the bridge gives such arrays an unconstrained `items: {}` before agy sees them.
- agy saves every session the bridge starts as a conversation. Remove old ones with `agy conversations clean`.

## Build

```sh
bun install
bun test ./test
./scripts/package.sh   # dist/anyin233-agy-<version>-any.hyabundle
```
