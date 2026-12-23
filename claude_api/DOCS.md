# Claude API

A small HTTP API in front of the official `claude` CLI, authenticated with your own Claude Pro login.
Requests count against your Pro usage limits. For personal, household use only; do not expose it publicly or share it.

## Setup

1. On any machine with Claude Code installed and logged in to your Pro account, run `claude setup-token`
   and copy the token it prints.
2. In the add-on options, set:
   - `oauth_token`: the token from step 1.
   - `api_token`: any long random string. Clients must send it as `Authorization: Bearer <api_token>`.
3. Start the add-on.

Alternative to step 1: copy `~/.claude/.credentials.json` into the add-on config folder as `.claude/.credentials.json`.

## API

`POST http://<ha-host>:8099/v1/ask`

```json
{ "prompt": "Say hello", "system": "optional", "model": "optional", "session_id": "optional" }
```

Response:

```json
{ "result": "Hello!", "session_id": "...", "usage": {}, "cost_usd": 0 }
```

Pass the returned `session_id` back to continue a conversation. `GET /health` needs no token.

## OpenAI-compatible API

For apps that speak the OpenAI protocol (Open WebUI, LiteLLM and similar):

- Base URL: `http://<ha-host>:8099/v1`
- API key: your `api_token`
- Model: any name. Names starting with `claude`, `sonnet`, `opus`, `haiku` or `fable` are passed to the CLI; anything else uses `default_model`.

Clients that use Anthropic's native format (LiteLLM does this for models named `claude-*`) are supported too:
`POST /v1/messages`, with the token in either `x-api-key` or `Authorization: Bearer`. For those, use the base URL
without `/v1` (`http://<ha-host>:8099`), because the client appends `/v1/messages` itself. A doubled path such as
`/v1//v1/messages` is tolerated.

Supported: `POST /v1/chat/completions` (including `stream: true` and tool calling, see below) and `GET /v1/models`.

### Images and PDFs

User messages can include images (JPEG, PNG, GIF or WebP) and PDF files. They have to be sent inside the request as base64:

- OpenAI format: `image_url` parts, and `file` parts with `file_data`, both holding a `data:<type>;base64,...` URL.
- Anthropic format: `image` and `document` blocks with a `base64` source.

Links to images on the web are refused with an error, and `/v1/ask` takes text only. A request can be up to 32 MB in
total, and Claude has its own, lower limits for a single image. Images use more of your Pro limit than text does.

### Streaming

`stream: true` works on `/v1/chat/completions` and `/v1/messages`: the reply is sent as server-sent events while Claude
writes it, not all at once at the end. The first words arrive after the Claude CLI has started, usually a few seconds.

- Closing the connection stops the Claude process.
- A request that asks for JSON (for example Tandoor's recipe import) is not streamed live, because the reply has to be
  cleaned up as a whole first. With `stream: true` such a client still gets a valid event stream, but it arrives in one go.
- A request containing a YouTube, Instagram or Facebook link starts streaming after the transcript or caption has been fetched.
- `/v1/ask` does not stream.

## Voice assistants

For a Home Assistant voice pipeline, put `/voice` in front of the API path. Other apps keep using the normal URLs, so
Tandoor and similar clients are not affected.

- OpenAI-style clients: base URL `http://<ha-host>:8099/voice/v1`
- Anthropic-style clients: base URL `http://<ha-host>:8099/voice`

Requests under `/voice` differ in two ways. This applies to `/v1/chat/completions` and `/v1/messages`, not `/v1/ask`.

- **Spoken replies:** Claude is told to answer in one or two short sentences of plain speech, with no markdown, lists or
  emoji. This replaces Claude Code's own system prompt. Set `voice_instructions` to use your own wording instead. Any
  system prompt sent by the client is added after it.
- **Conversation memory:** the add-on continues the same conversation while requests keep coming, and only sends Claude
  the newest message. The conversation ends after `voice_memory_minutes` without a request (default 10; `0` turns memory
  off, and the add-on then uses only the history the client sends). Memory is kept until the add-on restarts.

All voice requests share one conversation unless the client sends a `user` field (OpenAI) or `metadata.user_id`
(Anthropic). In a home with several voice devices, this means they usually share the same memory.

## Tool calling (controlling Home Assistant)

Requests that include `tools` (OpenAI `tools`, or Anthropic `tools` with an `input_schema`) get tool calls back in the
client's own format: `tool_calls` with `finish_reason: "tool_calls"` (OpenAI), or `tool_use` blocks with
`stop_reason: "tool_use"` (Anthropic). Streaming works too. This lets a Home Assistant conversation agent control
devices: in Custom Conversation, choose the **Assist** API instead of "No control".

How it works: the Claude CLI cannot be given a client's tools directly, so the add-on lists them in the system prompt
and asks Claude to write each call as `<tool_call>{"name": ..., "arguments": {...}}</tool_call>`. The add-on turns that
into a real tool call. The client runs the tool and sends the result back, and the add-on shows it to Claude as a
`<tool_result>` block.

- Claude follows this format well but not perfectly. A call to a tool that was not offered, or one whose JSON cannot be
  read, is dropped and logged, and the reply is then returned as text.
- Each step is a separate Claude run, so a voice command takes at least two runs (the call, then the spoken answer).
  Turning on **Prefer handling commands locally** in your voice assistant keeps simple commands such as "turn on the
  kitchen light" in Home Assistant itself, which is faster and uses none of your Pro limit.
- `tool_choice` is respected: `none` hides the tools, and `required` or a named tool tells Claude it must call one.
- Requests with tools skip the JSON clean-up described under "JSON replies".
- On the `/voice` path, conversation memory includes tool calls: after a call, the add-on sends Claude only the tool
  results, not the whole history again.

## YouTube links

Claude cannot watch video, so when a prompt contains a YouTube link (`youtube.com/watch`, `youtu.be`, Shorts or live URLs)
the add-on fetches the video's captions with `yt-dlp` and appends the transcript to the prompt. This works on every
endpoint. Up to 3 videos per request, and each transcript is cut at 60,000 characters.

- Options: `fetch_youtube_captions` (on by default) and `caption_languages` (a `yt-dlp` pattern, default `en.*`; for
  example `de.*,en.*`).
- Manual and auto-generated captions are both used. A video with no captions at all gets a note saying so, and Claude is
  not given a transcript.
- This part covers YouTube only; see "Instagram links" and "Facebook links" below for those. YouTube sometimes blocks `yt-dlp` from server addresses, and the tool needs updating
  from time to time: see "Updates" below.
- Claude only sees what is said, not what is shown on screen.

## Instagram links

When a prompt contains an Instagram post or reel link (`instagram.com/reel/...`, `/reels/...`, `/p/...` or `/tv/...`)
and `fetch_instagram_captions` is on (the default), the add-on reads the post's **caption** with `yt-dlp` and appends it
to the prompt. This is the text the author wrote under the post. Instagram has no subtitles, so anything that is only
spoken in the video is not available: a post whose caption says "recipe in the video" gives Claude nothing to work with.

Instagram usually refuses requests that are not logged in, so many fetches fail without cookies. The failure is reported
to Claude and shown in the add-on log, and Claude is not given a made-up caption. To log in:

1. Use a throwaway Instagram account, not your main one: scraping is against Instagram's terms and can get an account
   restricted.
2. Log in to that account in a desktop browser and export its cookies in Netscape format with a cookies.txt extension.
3. Save the file as `instagram_cookies.txt` in the add-on config folder (`/addon_configs/<id>_claude_api/`, reachable
   from the File editor or Samba add-ons). The add-on uses it automatically if it exists, and never modifies it.

The cookie file is a copy of a logged-in session: keep it private, and delete it to stop using it.

## Facebook links

When a prompt contains a Facebook reel or video link and `fetch_facebook_captions` is on (the default), the add-on reads
the post's **caption** with `yt-dlp` and appends it to the prompt, the same way as for Instagram. Supported links:
`facebook.com/share/r/...` and `/share/v/...` (the links the Share button gives), `/reel/...`, `/watch/?v=...`,
`/<page>/videos/...` and `fb.watch/...`.

- Only the text under the post is read, not what is said in the video.
- Public reels normally work without a login. For posts that need one, save cookies exported from a throwaway account
  as `facebook_cookies.txt` in the add-on config folder, following the same steps as for Instagram.

## Connectors (MCP servers)

Connectors give Claude extra tools, such as a search service or an image generator. They are MCP servers, and are set
up in the add-on's **Configuration** tab under `connectors`. Each entry has:

- `name`: your name for it, using only letters, digits, `_` and `-`.
- `url`: the service's MCP address, for example `https://example.com/mcp`.
- `token` (optional): the service's key. It is sent as `Authorization: Bearer <token>`.
- `header` (optional): the header to send the key in instead, for services that want for example `x-api-key`. The key
  is then sent as it is, without `Bearer`.
- `transport` (optional): `http` (the default) or `sse`, for older services that only offer server-sent events.

In YAML mode, the list looks like this:

```yaml
connectors:
  - name: my-service
    url: https://example.com/mcp
    token: <your key>
```

Changes in the Configuration tab apply after the add-on restarts, which Home Assistant offers when you save.

For local servers started as a program (for example an `npx` package), or settings the form does not offer, use a file
named `connectors.json` in the add-on config folder (`/addon_configs/<id>_claude_api/`), in the format Claude Code uses:

```json
{
  "mcpServers": {
    "local-tool": {
      "command": "npx",
      "args": ["-y", "<some-mcp-package>"]
    }
  }
}
```

The file is read on every request, so its changes apply without a restart. Both are used together; when a name is in
both, the Configuration tab wins. The add-on log lists the connectors it found, or says why an entry or the file was
not used.

- Claude may use every tool of every connector, without asking, on every request: Tandoor imports, voice and
  automations alike. Text Claude reads, such as an Instagram caption or a web page, could try to make it misuse a tool,
  so only add services whose tools you are comfortable with that.
- A connector that cannot be reached is skipped; the others still work.
- Use services that accept a key in a header. Sign-in in a browser window (OAuth) is not possible inside the add-on.
- Connectors you added in the Claude apps or on claude.ai are not used here; add the service here instead, if it offers
  an MCP address and a key.
- Using tools takes extra time, so raise `timeout_seconds` if requests start timing out.
- Replies are still text only: a connector that makes an image gives Claude a link or description, not a picture file.

## AI Task (structured data)

Home Assistant's `ai_task.generate_data` action can ask for structured data with `structure`. The integration then sends
a JSON schema with the request (OpenAI `response_format` of type `json_schema`, or Anthropic `output_config.format`).
The add-on passes that schema to the Claude CLI, which checks the reply against it, and returns the result as the reply
text. If the CLI gives no checked result, the add-on asks once more with the schema written into the prompt.

The add-on is not an AI Task provider itself: you need an integration that offers **Add AI task** and lets you set the
server address, such as an OpenAI-compatible community integration set to use the Chat Completions API. Integrations
that only use OpenAI's Responses API (`/v1/responses`) do not work with the add-on. Images and PDF files
added as `attachments` are passed on to Claude, if the integration sends them.

## JSON replies

Apps like Tandoor's AI import expect the reply to be one JSON object. With `clean_json_replies` on (the default):

- A request that asks for JSON (for example "return ... as JSON" or "schema.org") gets an instruction added at the end of
  the prompt telling Claude to reply with raw JSON only, with no code fence and no explanations. If the request mentions
  `schema.org/recipe`, the instruction also asks for exactly one Recipe object: when a video or page contains several
  recipes they are merged into one, with each part as its own section.
- The reply is then tidied before it is returned: the code fence (closed or not) and any text around it are removed
  (for requests that asked for JSON), a list holding a single object is unwrapped to that object, and a reply that was
  cut off mid-way is repaired by closing its open brackets and dropping a dangling comma. The add-on log says when a
  repair happened, and warns when the reply is a list of several items.

Replies that cannot be read as JSON are never changed. A repaired reply may be missing whatever was cut off.

## Logging requests

The `log_requests` option controls what is written to the add-on log (Settings → Add-ons → Claude API → Log):

- `off` (default): only errors and one `... ok in Nms` line per successful request.
- `summary`: one line per request with the method, path, status, duration, client address and request size.
- `full`: the summary line plus the complete request body, the complete response body, the final prompt sent to Claude
  (including any YouTube transcripts that were added) and Claude's raw reply before JSON tidying. Each block is cut at
  50,000 characters.

`Authorization` and `x-api-key` headers are never logged, but recipes, prompts and replies are, so use `full` only
while troubleshooting and set it back to `off` afterwards. `/health` checks are not logged.

## Home Assistant example

```yaml
rest_command:
  claude_ask:
    url: "http://localhost:8099/v1/ask"
    method: post
    headers:
      Authorization: "Bearer YOUR_API_TOKEN"
      Content-Type: "application/json"
    payload: '{"prompt": {{ prompt | tojson }}}'
    timeout: 120
```

Call it with `response_variable` to read `content.result` in an automation or script.

## Updates

The Claude CLI and `yt-dlp` are pinned to exact versions in the `Dockerfile`. Once a day a GitHub workflow looks for newer
versions. If there is one, it builds the add-on image with it, checks that both tools start, raises the add-on version
and publishes a GitHub release. Home Assistant then offers the update like any other, and installing it brings the new
versions. Rebuilding the add-on without updating it keeps the pinned versions.

To check right away, run **Update dependencies** from the repository's Actions tab.

## Notes

- The CLI's built-in tools (shell, file access) are disabled. Apart from connectors (see "Connectors"), Claude can only use the tools a client sends, and only by
  asking the client to run them (see "Tool calling").
- Each request starts a CLI process, so expect a few seconds of latency.
- `max_concurrent` limits parallel requests; extra ones wait in a queue.
