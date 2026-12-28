// Read only the already playing assistant audio. Never reroute playback through
// Web Audio: suspension or teardown of the meter must not silence the player.
export function mouthMeter(audio?: HTMLAudioElement) {
  let context: AudioContext | undefined;
  let stream: MediaStream | undefined;
  let analyser: AnalyserNode | undefined;
  const samples = new Float32Array(1024);
  let previous = 0;
  const dispose = () => {
    stream?.getTracks().forEach(track => track.stop());
    void context?.close().catch(() => {});
    context = undefined;
    analyser = undefined;
  };
  try {
    const player = audio as (HTMLAudioElement & {captureStream?: () => MediaStream}) | undefined;
    if (player?.captureStream && window.AudioContext) {
      stream = player.captureStream();
      context = new AudioContext();
      analyser = context.createAnalyser();
      analyser.fftSize = samples.length;
      context.createMediaStreamSource(stream).connect(analyser);
      void context.resume().catch(dispose);
    }
  } catch { dispose(); }
  return {
    dispose,
    read() {
      if (audio?.paused || audio?.ended || audio?.muted) return 0;
      if (!analyser || context?.state !== 'running') return 0.28 + 0.19 * Math.sin(performance.now() / 52);
      analyser.getFloatTimeDomainData(samples);
      const rms = Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);
      const target = Math.min(1, Math.max(0, (rms - 0.012) * 6));
      previous += (target - previous) * (target > previous ? 0.8 : 0.48);
      return previous;
    },
  };
}
