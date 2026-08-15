/**
 * Procedural audio — no files to load, no decode stall on entering XR.
 *
 * The wind bed does more work here than the sound effects do. Speed you can hear
 * is speed you can time against, and a filtered noise bed whose cutoff tracks
 * velocity gives you a continuous readout of how fast you are going even when
 * you are looking straight up at an anchor with nothing in view to judge by.
 */

let ctx = null;
let master = null;
let noiseBuffer = null;
let wind = null;

function makeNoise(context, seconds = 2) {
  const buffer = context.createBuffer(1, context.sampleRate * seconds, context.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  return buffer;
}

export function initAudio() {
  if (ctx) return ctx;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;

  ctx = new AudioCtx();
  master = ctx.createGain();
  master.gain.value = 0.75;
  master.connect(ctx.destination);
  noiseBuffer = makeNoise(ctx);

  // Wind: one looping noise source that never stops. Starting and stopping a
  // source per gust costs more than leaving one running at zero gain.
  const source = ctx.createBufferSource();
  source.buffer = noiseBuffer;
  source.loop = true;

  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = 200;
  filter.Q.value = 0.6;

  const gain = ctx.createGain();
  gain.gain.value = 0;

  source.connect(filter).connect(gain).connect(master);
  source.start();
  wind = { filter, gain };

  return ctx;
}

export function resumeAudio() {
  if (!ctx) initAudio();
  if (ctx?.state === 'suspended') ctx.resume();
}

/** Continuous wind bed. @param {number} speed m/s */
export function setWind(speed) {
  if (!wind || !ctx) return;
  const t = Math.min(1, Math.max(0, (speed - 6) / 45));
  const now = ctx.currentTime;
  wind.gain.gain.setTargetAtTime(t * t * 0.32, now, 0.15);
  wind.filter.frequency.setTargetAtTime(220 + t * 1500, now, 0.15);
}

function burst({ duration, peak, from, to, type = 'bandpass', q = 1.2 }) {
  if (!ctx) return;
  const now = ctx.currentTime;

  const source = ctx.createBufferSource();
  source.buffer = noiseBuffer;
  source.loop = true;

  const filter = ctx.createBiquadFilter();
  filter.type = type;
  filter.Q.value = q;
  filter.frequency.setValueAtTime(from, now);
  filter.frequency.exponentialRampToValueAtTime(Math.max(40, to), now + duration);

  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(peak, now + duration * 0.12);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

  source.connect(filter).connect(gain).connect(master);
  source.start(now);
  source.stop(now + duration + 0.02);
}

/** The thwip. Fast downward sweep — a web leaving the shooter. */
export function playFire() {
  burst({ duration: 0.16, peak: 0.3, from: 4200, to: 700, q: 1.6 });
}

/** Sharp click when the web lands and the rope goes live. */
export function playAttach() {
  burst({ duration: 0.07, peak: 0.32, from: 2400, to: 1100, q: 3 });
}

/** Rope tension on a hard catch. @param {number} force 0..1 */
export function playCatch(force) {
  burst({ duration: 0.22, peak: 0.1 + force * 0.28, from: 900, to: 180, q: 2.2 });
}

/** Wet snap on release. */
export function playRelease() {
  burst({ duration: 0.09, peak: 0.14, from: 1600, to: 2600, q: 2 });
}

/** Meeting the ground. @param {number} force 0..1 */
export function playImpact(force) {
  burst({ duration: 0.4, peak: 0.15 + force * 0.35, from: 420, to: 60, type: 'lowpass', q: 0.8 });
}
