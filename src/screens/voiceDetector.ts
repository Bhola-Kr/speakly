import { NativeModules } from 'react-native';

const { VoiceDetector } = NativeModules;

export interface VoiceResult {
  gender: 'male' | 'female' | 'unknown';
  pitch: number;
  confidence: number;
  samples: number;
  localUri?: string;
  durationMs?: number;
}

export default {
  /**
   * Starts microphone recording.
   */
  startRecording(quick = false): Promise<boolean> {
    if (!VoiceDetector)
      return Promise.reject(
        new Error('Voice recording is unavailable on this build.'),
      );
    return quick
      ? VoiceDetector.startVoiceSample()
      : VoiceDetector.startRecording();
  },

  /**
   * Stops recording and verifies the recorded voice.
   */
  stopAndVerify(quick = false): Promise<VoiceResult> {
    return quick
      ? VoiceDetector.stopVoiceSample()
      : VoiceDetector.stopAndVerify();
  },
};
