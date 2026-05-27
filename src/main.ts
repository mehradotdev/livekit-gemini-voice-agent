import { fileURLToPath } from 'node:url';

import { cli, defineAgent, type JobContext, voice, ServerOptions } from '@livekit/agents';
import * as google from '@livekit/agents-plugin-google';
import dotenv from 'dotenv';

import { Assistant } from './agent/assistant.ts';
import {
  endCallDisconnectDelayMs,
  endCallPostPlayoutGraceMs,
  endCallShutdownFallbackMs,
  failedSessionDisconnectDelayMs,
  initialSyntheticGreetingDelayMs,
  resolveRealtimeModelName,
} from './config.ts';
import {
  getActiveRealtimeSession,
  injectSyntheticGreetingTrigger,
  scheduleCallLifecycleTimers,
} from './agent/realtime-session.ts';

dotenv.config();

export default defineAgent({
  entry: async (ctx: JobContext) => {
    let endCallDisconnectTimer: NodeJS.Timeout | undefined;
    let endCallShutdownTimer: NodeJS.Timeout | undefined;
    let endCallRequested = false;
    let endCallShutdownStarted = false;
    let failedSessionDisconnectTimer: NodeJS.Timeout | undefined;
    let callerSpokeDuringGreetingWindow = false;
    let syntheticGreetingTimer: NodeJS.Timeout | undefined;
    const realtimeVoice = process.env.GEMINI_VOICE ?? 'Puck';

    // One realtime session owns the entire phone call lifecycle for this job.
    const realtimeModel = new google.beta.realtime.RealtimeModel({
      model: resolveRealtimeModelName(),
      voice: realtimeVoice,
      contextWindowCompression: {
        triggerTokens: '25000',
        slidingWindow: {
          targetTokens: '8000',
        },
      },
    });

    const session = new voice.AgentSession({
      llm: realtimeModel,
    });

    const clearCallLifecycleTimers = scheduleCallLifecycleTimers(ctx);

    const markCallerSpeech = (event: voice.UserStateChangedEvent): void => {
      if (event.newState === 'speaking') {
        callerSpokeDuringGreetingWindow = true;
      }
    };

    const startEndCallShutdown = (): void => {
      if (endCallShutdownStarted) {
        return;
      }

      endCallShutdownStarted = true;

      if (endCallShutdownTimer) {
        clearTimeout(endCallShutdownTimer);
        endCallShutdownTimer = undefined;
      }

      session.shutdown({ drain: true });
    };

    const requestEndCall = (waitForPlayout: () => Promise<void>): void => {
      endCallRequested = true;

      if (!endCallShutdownTimer) {
        endCallShutdownTimer = setTimeout(() => {
          startEndCallShutdown();
        }, endCallShutdownFallbackMs);
      }

      setTimeout(() => {
        void waitForPlayout()
          .then(() => {
            setTimeout(() => {
              startEndCallShutdown();
            }, endCallPostPlayoutGraceMs);
          })
          .catch(() => {
            startEndCallShutdown();
          });
      }, 0);
    };

    session.on(voice.AgentSessionEventTypes.UserStateChanged, markCallerSpeech);

    session.on(voice.AgentSessionEventTypes.Close, (event) => {
      clearCallLifecycleTimers();

      if (syntheticGreetingTimer) {
        clearTimeout(syntheticGreetingTimer);
        syntheticGreetingTimer = undefined;
      }

      session.off(voice.AgentSessionEventTypes.UserStateChanged, markCallerSpeech);

      if (endCallDisconnectTimer) {
        clearTimeout(endCallDisconnectTimer);
        endCallDisconnectTimer = undefined;
      }

      if (endCallShutdownTimer) {
        clearTimeout(endCallShutdownTimer);
        endCallShutdownTimer = undefined;
      }

      if (failedSessionDisconnectTimer) {
        clearTimeout(failedSessionDisconnectTimer);
        failedSessionDisconnectTimer = undefined;
      }

      if (event.reason === 'error') {
        failedSessionDisconnectTimer = setTimeout(() => {
          void ctx.deleteRoom(ctx.room.name);
        }, failedSessionDisconnectDelayMs);
        return;
      }

      if (!endCallRequested) {
        return;
      }

      endCallDisconnectTimer = setTimeout(() => {
        void ctx.deleteRoom(ctx.room.name);
      }, endCallDisconnectDelayMs);
    });

    ctx.addShutdownCallback(async () => {
      clearCallLifecycleTimers();

      if (syntheticGreetingTimer) {
        clearTimeout(syntheticGreetingTimer);
      }

      if (endCallDisconnectTimer) {
        clearTimeout(endCallDisconnectTimer);
      }

      if (failedSessionDisconnectTimer) {
        clearTimeout(failedSessionDisconnectTimer);
      }

      session.off(voice.AgentSessionEventTypes.UserStateChanged, markCallerSpeech);

      if (endCallShutdownTimer) {
        clearTimeout(endCallShutdownTimer);
      }
    });

    await session.start({
      agent: new Assistant(requestEndCall),
      room: ctx.room,
    });

    syntheticGreetingTimer = setTimeout(() => {
      if (callerSpokeDuringGreetingWindow) {
        return;
      }

      const realtimeSession = getActiveRealtimeSession(session);

      if (!realtimeSession) {
        console.warn(
          'Synthetic greeting trigger skipped because the realtime session is not available yet.',
        );
        return;
      }

      void injectSyntheticGreetingTrigger(realtimeSession, realtimeVoice).catch(
        (error) => {
          console.warn('Synthetic greeting trigger failed.', { error });
        },
      );
    }, initialSyntheticGreetingDelayMs);
  },
});

cli.runApp(
  new ServerOptions({
    agent: fileURLToPath(import.meta.url),
    agentName: 'gemini-live-poc',
  }),
);
