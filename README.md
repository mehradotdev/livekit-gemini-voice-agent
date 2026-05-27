# livekit-gemini-voice-agent

Inbound AI voice agent built with Gemini Live API, LiveKit, and Vobiz.

This project accepts inbound phone calls through Vobiz, routes them into LiveKit over SIP, and handles the live conversation with Gemini's realtime voice model. The agent is implemented in Node.js and TypeScript and includes native tool calling for weather lookups and currency conversion.

## Overview

- Inbound PSTN calls arrive through Vobiz.
- Vobiz forwards the call to LiveKit SIP.
- LiveKit dispatches the room to this agent worker.
- Gemini Live handles realtime speech input, reasoning, tool use, and audio output.
- The agent can resolve locations, fetch weather, convert currencies, and end calls cleanly.

## Features

- Inbound AI voice agent for phone calls
- Gemini 3.1 Live realtime voice model integration
- LiveKit agent runtime with cloud deployment support
- Vobiz to LiveKit SIP routing flow
- Native tool calling for weather and currency conversion
- Synthetic first-turn greeting trigger when the caller is silent after connect
- Multilingual behavior with Hindi-first default instructions

## Tech Stack

- Node.js 22+
- TypeScript
- pnpm
- LiveKit Agents SDK
- LiveKit Google plugin
- Gemini Live API
- Vobiz SIP trunking

## Project Structure

```text
src/
  main.ts                  LiveKit worker entrypoint
  config.ts                Runtime defaults and system instructions
  agent/
    assistant.ts           Agent instructions and tool wiring
    realtime-session.ts    Synthetic greeting and session helpers
  utils/
    http.ts                HTTP helper
    location.ts            Location resolution helper
```

## Prerequisites

- Node.js 22 or newer
- pnpm 10 or newer
- A Google AI Studio API key
- A LiveKit Cloud project
- A Vobiz inbound trunk or number that can forward calls to LiveKit

## Environment Variables

Copy the example file:

```bash
cp .env.example .env
```

Required values:

```env
LIVEKIT_URL=wss://your-project.livekit.cloud
LIVEKIT_API_KEY=your_livekit_api_key
LIVEKIT_API_SECRET=your_livekit_api_secret
GOOGLE_API_KEY=your_gemini_api_key
GEMINI_MODEL=gemini-3.1-flash-live-preview
GEMINI_VOICE=Sulafat
```

## Local Development

Install dependencies:

```bash
corepack enable
pnpm install
```

Start the agent locally:

```bash
pnpm dev
```

Useful commands:

```bash
pnpm build
pnpm typecheck
pnpm format:check
```

## LiveKit and Vobiz Setup

### LiveKit Cloud

1. Create a LiveKit Cloud project.
2. Copy `LIVEKIT_URL`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET`.
3. Create an inbound SIP trunk for the phone number that Vobiz will forward.
4. Create a dispatch rule for that inbound trunk.
5. Set `roomConfig.agents` to `gemini-live-poc` so LiveKit dispatches calls to this worker.

### Vobiz

1. Create an origination URI that points to the LiveKit SIP endpoint.
2. Use the LiveKit SIP hostname without the `sip:` prefix.
3. If needed, use `host:port` format such as `your-subdomain.sip.livekit.cloud:5060`.
4. Point the Vobiz inbound trunk primary URI at that LiveKit SIP endpoint.
5. Link your DID or purchased number to that inbound trunk.

## Deployment

Authenticate the LiveKit CLI once:

```bash
lk cloud auth
```

Build locally before the first deploy if you want an extra sanity check:

```bash
pnpm build
```

First deploy for a new agent:

```bash
lk agent create --secrets-file .env --region ap-south .
```

Subsequent deploys:

```bash
lk agent deploy --secrets-file .env --region ap-south --yes .
```

If the agent already exists in LiveKit Cloud and this checkout does not have `livekit.toml` yet:

```bash
lk agent config --id <existing-agent-id> .
```

View logs:

```bash
lk agent logs
lk agent logs --log-type=build
```

## Voice Session Notes

- If the caller speaks first, the assistant responds on that first user turn.
- If the line stays silent briefly after connect, the worker injects a synthetic `hi` turn so Gemini can produce its own natural greeting.
- The agent is tuned for short, natural phone-call responses rather than long-form answers.

## Built-in Tools

- Weather lookup for natural-language locations
- Currency conversion between three-letter currency codes

Example prompts:

- "What's the weather like in Paris right now?"
- "Can you convert 150 USD to JPY?"

## Troubleshooting

- If the call rings but no bot answers, check that the LiveKit dispatch rule includes `gemini-live-poc` in `roomConfig.agents`.
- If Vobiz shows calls but LiveKit does not, verify the Vobiz primary URI points to the LiveKit SIP endpoint and the same phone number is configured on the LiveKit inbound trunk.
- If the cloud agent shows an error after deployment, inspect logs with `lk agent logs` and `lk agent logs --log-type=build`.

## Notes

- The runtime uses `defineAgent` and `voice.AgentSession` from the LiveKit Agents SDK.
- Gemini runs through `@livekit/agents-plugin-google`.
- Docker builds run `pnpm download-files`, so that script must remain valid.
- The production start command runs the built output directly with `node dist/main.js start`.