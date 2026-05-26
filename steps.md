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
3. Open the SIP section and create an inbound SIP ingress.
4. Save the generated SIP URI and any username/password credentials.

### Vobiz

1. Create an outbound SIP trunk that points to the LiveKit SIP URI.
2. Enter the LiveKit SIP credentials if authentication is enabled.
3. Route your DID or phone number to that SIP trunk.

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
GEMINI_MODEL=gemini-2.5-flash-native-audio-preview-12-2025
GEMINI_VOICE=Puck
```

## 4. Run the agent locally

Start the LiveKit worker in development mode:

```bash
pnpm dev
```

When the worker reports that it is running, call the Vobiz-backed phone number. The greeting should play immediately. You can test the built-in tools with requests such as:

- _"What's the weather like in Paris right now?"_
- _"Can you convert 150 US Dollars into Japanese Yen?"_

## 5. Deploy to LiveKit Cloud

Authenticate the CLI and deploy the worker:

```bash
lk cloud auth
pnpm build
lk agent create
```

## 6. Notes on the implementation

- The current code uses LiveKit's current Node agent runtime with `defineAgent` and `voice.AgentSession`.
- Gemini runs as a realtime model through `@livekit/agents-plugin-google`.
- Weather and currency conversion are exposed as native function tools using `zod` schemas.
- The tools use short HTTP timeouts to keep phone interactions responsive.

## 7. Gemini 3.1 limitations for this repo

This project currently defaults to `gemini-2.5-flash-native-audio-preview-12-2025` instead of `gemini-3.1-flash-live-preview`.

That is intentional. The current agent flow depends on `session.generateReply()` to trigger the opening greeting immediately after the call connects. LiveKit's Google realtime plugin currently documents that `generateReply()` is not compatible with Gemini 3.1 realtime models, so that greeting flow can break if you switch models without changing the agent logic.

Additional limitations called out by the LiveKit Gemini realtime documentation:

- `generateReply()` is not compatible with Gemini 3.1 realtime models. This affects explicit greetings, reconnect replies, post-tool follow-up turns, and other server-triggered responses.
- `update_instructions()` and `update_chat_ctx()` are not compatible with Gemini 3.1 in LiveKit realtime sessions.
- Multi-agent handoffs that rely on instruction updates during a session are therefore also affected.
- Asynchronous function calling is not supported with Gemini 3.1 in this integration; the model waits for tool results before continuing.
- Affective dialog and proactive audio are not supported on Gemini 3.1 models.
- Gemini 3.1 uses `thinkingLevel` values such as `minimal`, `low`, `medium`, and `high`, while Gemini 2.5 models use `thinkingBudget`.

Basic voice conversations, tool calling, and audio input/output do work with Gemini 3.1. If you want to try it later, treat it as a flow redesign rather than a simple model swap.
