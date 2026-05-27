import { llm, type JobContext, voice } from '@livekit/agents';
import * as google from '@livekit/agents-plugin-google';

import {
  maxCallDurationMs,
  syntheticGreetingTriggerText,
  syntheticGreetingTtsModel,
} from '../config.ts';

/**
 * Schedule the hard room teardown that ends the SIP call.
 * Returning a cleanup function keeps timer lifecycle tied to the agent session.
 */
export function scheduleCallLifecycleTimers(ctx: JobContext): () => void {
  const timeout = setTimeout(() => {
    void ctx.deleteRoom(ctx.room.name);
  }, maxCallDurationMs);

  return () => {
    clearTimeout(timeout);
  };
}

type SyntheticGreetingRealtimeInput = {
  startUserActivity(): void;
  pushAudio(frame: Parameters<llm.RealtimeSession['pushAudio']>[0]): void;
  commitAudio(): Promise<void>;
};

type AgentSessionWithInternals = {
  activity?: {
    realtimeLLMSession?: llm.RealtimeSession;
  };
};

/**
 * The public AgentSession API does not expose the live RealtimeSession instance,
 * so the synthetic greeting hook reads it from the current activity once the
 * session has started.
 */
export function getActiveRealtimeSession(
  session: voice.AgentSession,
): SyntheticGreetingRealtimeInput | undefined {
  return (session as unknown as AgentSessionWithInternals).activity
    ?.realtimeLLMSession as SyntheticGreetingRealtimeInput | undefined;
}

/**
 * Feed a tiny synthetic user turn into Gemini Live so the model can produce
 * its own native-audio greeting when the caller stays silent after connect.
 */
export async function injectSyntheticGreetingTrigger(
  realtimeModel: SyntheticGreetingRealtimeInput,
  voiceName: string,
): Promise<void> {
  const triggerTts = new google.beta.TTS({
    model: syntheticGreetingTtsModel,
    voiceName,
  });
  triggerTts.on('error', (event) => {
    console.warn('Synthetic greeting TTS error.', event);
  });
  const synthesizedAudio = triggerTts.synthesize(syntheticGreetingTriggerText);

  realtimeModel.startUserActivity();

  try {
    for await (const audio of synthesizedAudio) {
      realtimeModel.pushAudio(audio.frame);
    }

    await realtimeModel.commitAudio();
  } finally {
    synthesizedAudio.close();
  }
}
