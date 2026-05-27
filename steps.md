````python
# Inbound AI Voice Agent POC

This repository now contains a minimal Node.js and TypeScript implementation of the inbound voice agent described in the original draft: LiveKit handles the media room and SIP ingress, Vobiz routes inbound calls into LiveKit, and Gemini provides the realtime conversational model with native tool calling.

## What is in this repo

- `src/main.ts`: LiveKit agent entrypoint with Gemini realtime model and two native tools.
- `package.json`: Node project metadata, scripts, and dependencies for `pnpm`.
- `tsconfig.json`: TypeScript compiler configuration.
- `.env.example`: Environment variables you need to set before running.
- `.gitignore`: Local environment ignores.

## 1. Manual vendor configuration

Before running the code, complete these external setup steps.

### Google AI Studio

1. Sign in to [Google AI Studio](https://aistudio.google.com/).
2. Create an API key.
3. Save it as `GOOGLE_API_KEY`.

### LiveKit Cloud

1. Create a LiveKit Cloud project.
2. Copy the project credentials:
   - `LIVEKIT_URL`
   - `LIVEKIT_API_KEY`
   - `LIVEKIT_API_SECRET`
3. Open Telephony -> SIP trunks and note the project SIP URI shown on that page, for example `sip:your-subdomain.sip.livekit.cloud`.
4. Create an inbound SIP trunk for the phone number that Vobiz will forward, for example `+918071583420`.
5. Leave SIP username and password empty unless you explicitly want authenticated trunking.
6. Open Telephony -> Dispatch rules and create an individual dispatch rule that matches the inbound trunk.
7. In that dispatch rule, add `roomConfig.agents` with the deployed or local worker agent name `gemini-live-poc`. Without agent dispatch, the call reaches LiveKit but no bot answers.

### Vobiz

1. In Inbound Trunks -> Origination URI, create a new origination URI that points to the LiveKit SIP endpoint.
2. Use the LiveKit SIP endpoint without the `sip:` prefix, for example `your-subdomain.sip.livekit.cloud`.
3. If Vobiz requires `host:port` format, use `your-subdomain.sip.livekit.cloud:5060`.
4. Start with `UDP` transport unless your provider requires a different transport.
5. Leave Vobiz credentials empty if the LiveKit inbound trunk has no SIP username and password configured.
6. In Inbound Trunks -> Trunks, set that origination URI as the trunk's Primary URI.
7. Link your DID or purchased phone number to that inbound trunk.
8. Vobiz webhook configuration is optional and is not required for basic call routing into LiveKit.

## 2. Local setup with `pnpm`

Install Node.js 22 or newer, then enable `pnpm` with Corepack if needed:

```bash
corepack enable
````

Then install the project dependencies:

```bash
pnpm install
```

## 3. Environment configuration

Copy the example environment file and fill in the real values:

```bash
cp .env.example .env
```

Required variables:

```env
LIVEKIT_URL=wss://your-project.livekit.cloud
LIVEKIT_API_KEY=your_livekit_api_key
LIVEKIT_API_SECRET=your_livekit_api_secret
GOOGLE_API_KEY=your_gemini_api_key
GEMINI_MODEL=gemini-3.1-flash-live-preview
GEMINI_VOICE=Puck
```

## 4. Run the agent locally

Start the LiveKit worker in development mode:

```bash
pnpm dev
```

When the worker reports that it is running, verify that it registers with LiveKit Cloud successfully.

Before placing a phone call, confirm these dashboard checks:

- The LiveKit inbound SIP trunk contains the same phone number that is linked in Vobiz.
- The LiveKit dispatch rule is attached to that SIP trunk.
- The LiveKit dispatch rule includes agent dispatch for `gemini-live-poc`.
- The Vobiz inbound trunk uses the LiveKit origination URI as its Primary URI.

When those checks are in place, call the Vobiz-backed phone number. If the caller speaks first, the assistant responds on that first user turn. If the line stays silent for about one second after connect, the worker injects a synthetic `hi` into Gemini Live so the model can greet first with its own native live-audio response. You can test the built-in tools with requests such as:

- _"What's the weather like in Paris right now?"_
- _"Can you convert 150 US Dollars into Japanese Yen?"_

## 5. Deploy to LiveKit Cloud

Authenticate the CLI once:

```bash
lk cloud auth
pnpm build
```

Use this command for the first cloud deploy in a project that does not already have an agent:

```bash
lk agent create --secrets-file .env --region ap-south .
```

Use this command for later code pushes after the agent already exists:

```bash
lk agent deploy --secrets-file .env --region ap-south --yes .
```

If the agent already exists in LiveKit Cloud but this checkout does not have a `livekit.toml` yet, generate it once before using `deploy`:

```bash
lk agent config --id <existing-agent-id> .
```

To view logs

```bash
lk agent logs
lk agent logs ---log-type=build
```

This repo's Docker build runs `pnpm download-files` during image creation, so `package.json` must keep a working `download-files` script.

If you deploy the worker to LiveKit Cloud, keep the dispatch rule agent name set to `gemini-live-poc` so inbound SIP calls continue to attach to the correct agent.

## 5.1 Troubleshooting the first call

- If the phone rings for about 30 seconds and then the carrier says the number is invalid or not answered, the most likely cause is that the LiveKit dispatch rule does not include `gemini-live-poc` in `roomConfig.agents`.
- If the call appears in Vobiz logs but not in LiveKit behavior, verify the Vobiz Primary URI points to the LiveKit SIP endpoint and that the inbound LiveKit trunk includes the same destination number.
- If the call reaches LiveKit and you hear more than about a second of silence after connect, make sure the worker is still running and the synthetic greeting trigger did not fail.

## 6. Notes on the implementation

- The current code uses LiveKit's current Node agent runtime with `defineAgent` and `voice.AgentSession`.
- Gemini runs as a realtime model through `@livekit/agents-plugin-google`, with `gemini-3.1-flash-live-preview` as the default model.
- The agent enables Live API context window compression to control token growth in longer calls.
- Weather and currency conversion are exposed as native function tools using `zod` schemas.
- The tools use short HTTP timeouts to keep phone interactions responsive.
- The spoken reply language is left open so the agent can follow the caller and behave as a multilingual assistant.
- The call flow now waits up to about one second for real caller speech. If none arrives, the worker injects a synthetic `hi` audio turn into Gemini Live so the model can produce its own natural greeting.
- The older remaining-time announcement feature has been removed from this repo.

## 7. Gemini 3.1 operating notes

This project now defaults to `gemini-3.1-flash-live-preview` permanently.

That means the runtime no longer uses `session.generateReply()` for proactive greeting, reconnect prompts, reminder announcements, or other server-triggered speech. Instead, the system prompt steers the assistant to greet in its first normal spoken response, driven either by the caller's real first utterance or by a synthetic `hi` audio trigger if the line stays silent briefly after connect.

Current limitations called out by the LiveKit Gemini realtime documentation that still matter for this repo:

- `generateReply()` is not compatible with Gemini 3.1 realtime models, so proactive server-triggered speech is intentionally not part of this flow.
- `update_instructions()` and `update_chat_ctx()` are not compatible with Gemini 3.1 in LiveKit realtime sessions.
- Multi-agent handoffs that rely on instruction updates during a session are therefore also affected.
- Asynchronous function calling is not supported with Gemini 3.1 in this integration; the model waits for tool results before continuing.
- Affective dialog and proactive audio are not supported on Gemini 3.1 models.
- Gemini 3.1 uses `thinkingLevel` values such as `minimal`, `low`, `medium`, and `high`, while Gemini 2.5 models use `thinkingBudget`.

Basic voice conversations, tool calling, and audio input/output do work with Gemini 3.1 in this design. If you later need proactive greetings or other server-triggered utterances again, that will require a separate speech path or a broader flow redesign.
