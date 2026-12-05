// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure-Node 48kHz 16-bit stereo PCM WAV synthesizer and asset resolver for
 * multi-layer UI sound effects (click, whoosh, chime) and an ambient pad bed.
 */

import fs from "node:fs";
import path from "node:path";

export const SHARED_ASSETS_DIR = path.resolve(import.meta.dirname, "../assets");
const SAMPLE_RATE = 48_000;

/**
 * Writes stereo floating-point samples in `[-1, 1]` to a 48kHz 16-bit PCM WAV file.
 *
 * @param {string} outputPath
 * @param {Float32Array} left
 * @param {Float32Array} right
 * @returns {string}
 */
function writeStereoWav(outputPath, left, right) {
  const numSamples = left.length;
  const channels = 2;
  const bitsPerSample = 16;
  const blockAlign = (channels * bitsPerSample) / 8;
  const byteRate = SAMPLE_RATE * blockAlign;
  const dataSize = numSamples * blockAlign;

  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(SAMPLE_RATE, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < numSamples; i++) {
    const l = Math.max(-1, Math.min(1, left[i]));
    const r = Math.max(-1, Math.min(1, right[i]));
    const offset = 44 + i * blockAlign;
    buffer.writeInt16LE(Math.round(l * 32767), offset);
    buffer.writeInt16LE(Math.round(r * 32767), offset + 2);
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, buffer);
  return outputPath;
}

/**
 * Resolves an audio asset from `<video>/assets/<filename>` or
 * `scripts/automations/assets/<filename>`, or invokes `synthesizeFn(destPath)`.
 *
 * @param {{
 *   filename: string,
 *   assetsDir?: string,
 *   projectOutDir: string,
 *   synthesizeFn: (destPath: string) => void,
 * }} options
 * @returns {string} Relative path inside `projectOutDir`
 */
function resolveAudioAsset(options) {
  const relPath = `media/audio/${options.filename}`;
  const destPath = path.join(options.projectOutDir, "media", "audio", options.filename);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });

  const candidates = [
    options.assetsDir ? path.join(options.assetsDir, options.filename) : null,
    path.join(SHARED_ASSETS_DIR, options.filename),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      fs.copyFileSync(candidate, destPath);
      return relPath;
    }
  }

  options.synthesizeFn(destPath);
  return relPath;
}

/**
 * Synthesizes a short (~45ms) tactile UI click transient.
 *
 * @param {string} outputPath
 * @returns {string}
 */
export function writeClickSfxWav(outputPath) {
  const numSamples = Math.round(SAMPLE_RATE * 0.045);
  const left = new Float32Array(numSamples);
  const right = new Float32Array(numSamples);

  for (let i = 0; i < numSamples; i++) {
    const t = i / SAMPLE_RATE;
    const attack = Math.min(1, t / 0.0015);
    const highEnv = Math.exp(-t * 210);
    const bodyEnv = Math.exp(-t * 95);
    const tone =
      0.52 * Math.sin(2 * Math.PI * 2200 * t) * highEnv +
      0.32 * Math.sin(2 * Math.PI * 3600 * t) * Math.exp(-t * 320) +
      0.28 * Math.sin(2 * Math.PI * 240 * t) * bodyEnv;
    const val = attack * tone * 0.72;
    left[i] = val;
    right[i] = val;
  }

  return writeStereoWav(outputPath, left, right);
}

/**
 * Synthesizes a smooth (~320ms) filtered stereo swoosh for scene transitions & scrolls.
 *
 * @param {string} outputPath
 * @returns {string}
 */
export function writeWhooshSfxWav(outputPath) {
  const durationSec = 0.32;
  const numSamples = Math.round(SAMPLE_RATE * durationSec);
  const left = new Float32Array(numSamples);
  const right = new Float32Array(numSamples);

  let seed = 0x13572468;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };

  let lpL = 0;
  let lpR = 0;
  let hpPrevL = 0;
  let hpPrevR = 0;

  for (let i = 0; i < numSamples; i++) {
    const u = i / numSamples;
    // Smooth sine-squared bell envelope.
    const env = Math.pow(Math.sin(Math.PI * u), 1.6);
    // Sweep lowpass cutoff from 240Hz -> 2400Hz -> 320Hz.
    const cutoff = 240 + 2160 * Math.sin(Math.PI * u);
    const alpha = Math.min(0.65, (2 * Math.PI * cutoff) / SAMPLE_RATE);

    const nL = nextRand();
    const nR = nL * 0.45 + nextRand() * 0.55;
    lpL += alpha * (nL - lpL);
    lpR += alpha * (nR - lpR);

    // Gentle high-pass at ~120Hz to remove sub-rumble.
    const hpL = lpL - hpPrevL * 0.96;
    const hpR = lpR - hpPrevR * 0.96;
    hpPrevL = lpL;
    hpPrevR = lpR;

    const airTone = 0.12 * Math.sin(2 * Math.PI * (160 + 260 * u) * (i / SAMPLE_RATE));
    const pan = 0.5 + 0.25 * Math.sin(Math.PI * (u - 0.5));
    left[i] = (hpL * 0.65 + airTone) * env * (1 - pan * 0.35);
    right[i] = (hpR * 0.65 + airTone) * env * (0.65 + pan * 0.35);
  }

  return writeStereoWav(outputPath, left, right);
}

/**
 * Synthesizes a warm (~850ms) major-9th harmonic chime for intro/outro reveals.
 *
 * @param {string} outputPath
 * @returns {string}
 */
export function writeChimeSfxWav(outputPath) {
  const durationSec = 0.85;
  const numSamples = Math.round(SAMPLE_RATE * durationSec);
  const left = new Float32Array(numSamples);
  const right = new Float32Array(numSamples);

  const notes = [
    { freq: 523.25, delay: 0.0, amp: 0.26, pan: -0.25 }, // C5
    { freq: 659.25, delay: 0.045, amp: 0.22, pan: 0.2 }, // E5
    { freq: 783.99, delay: 0.09, amp: 0.2, pan: -0.15 }, // G5
    { freq: 987.77, delay: 0.135, amp: 0.16, pan: 0.25 }, // B5
    { freq: 1174.66, delay: 0.18, amp: 0.14, pan: 0.0 }, // D6
  ];

  for (let i = 0; i < numSamples; i++) {
    const t = i / SAMPLE_RATE;
    let sumL = 0;
    let sumR = 0;

    for (const note of notes) {
      const nt = t - note.delay;
      if (nt <= 0) continue;
      const attack = Math.min(1, nt / 0.014);
      const decay = Math.exp(-nt * 4.2);
      const fundamental = Math.sin(2 * Math.PI * note.freq * nt);
      const overtone = 0.22 * Math.sin(2 * Math.PI * note.freq * 2 * nt) * Math.exp(-nt * 7.5);
      const sig = (fundamental + overtone) * attack * decay * note.amp;
      sumL += sig * (0.5 - note.pan * 0.35);
      sumR += sig * (0.5 + note.pan * 0.35);
    }

    left[i] = Math.tanh(sumL);
    right[i] = Math.tanh(sumR);
  }

  return writeStereoWav(outputPath, left, right);
}

/**
 * Synthesizes an upbeat 116 BPM deep-tech electronic synth bed (~-15 dBFS) matched to `durationMs`.
 * Blends warm stereo pads, a crisp muted 16th-note arpeggio pluck, and a subtle sub-bass pulse.
 *
 * @param {string} outputPath
 * @param {number} durationMs
 * @returns {string}
 */
export function writeAmbientPadWav(outputPath, durationMs) {
  const durationSec = Math.max(2, durationMs / 1000);
  const numSamples = Math.round(SAMPLE_RATE * durationSec);
  const left = new Float32Array(numSamples);
  const right = new Float32Array(numSamples);

  // 116 BPM deep-tech progression: Dm9 -> Bbmaj7 -> Fadd9 -> Csus4 (each 2 bars = 4.1379s).
  const bpm = 116;
  const beatSec = 60 / bpm;
  const sixteenthSec = beatSec / 4;
  const barSec = beatSec * 4;
  const chordLenSec = barSec * 2;

  const chords = [
    { bass: 73.42, pad: [146.83, 220.0, 261.63, 329.63], arp: [293.66, 440.0, 523.25, 659.25] }, // Dm9
    { bass: 58.27, pad: [116.54, 174.61, 220.0, 293.66], arp: [233.08, 349.23, 440.0, 587.33] }, // Bbmaj7
    { bass: 87.31, pad: [174.61, 261.63, 329.63, 392.0], arp: [349.23, 523.25, 659.25, 783.99] }, // Fmaj9
    { bass: 65.41, pad: [130.81, 196.0, 261.63, 293.66], arp: [261.63, 392.0, 523.25, 587.33] }, // Csus2
  ];
  const arpPattern = [0, 2, 1, 3, 0, 2, 3, 1];

  const fadeInSec = 0.35;
  const fadeOutSec = 0.85;
  let arpLpL = 0;
  let arpLpR = 0;

  for (let i = 0; i < numSamples; i++) {
    const t = i / SAMPLE_RATE;
    const fadeIn = Math.min(1, t / fadeInSec);
    const fadeOut = Math.min(1, Math.max(0, (durationSec - t) / fadeOutSec));
    const masterEnv = fadeIn * fadeOut;

    const chordPos = (t / chordLenSec) % chords.length;
    const idxA = Math.floor(chordPos) % chords.length;
    const idxB = (idxA + 1) % chords.length;
    const frac = chordPos - Math.floor(chordPos);
    const blend = frac > 0.85 ? (frac - 0.85) / 0.15 : 0;
    const smoothBlend = blend * blend * (3 - 2 * blend);

    const chordA = chords[idxA];
    const chordB = chords[idxB];

    // Quarter-note sidechain pump (subtle breathing pulse rather than heavy club duck)
    const beatPhase = (t / beatSec) % 1;
    const pulse = 0.72 + 0.28 * Math.pow(beatPhase, 0.45);
    const kickEnv = Math.exp(-beatPhase * 22);
    const subFreq = chordA.bass * (1 - smoothBlend) + chordB.bass * smoothBlend + 42 * Math.exp(-beatPhase * 45);
    const sub = 0.22 * Math.sin(2 * Math.PI * subFreq * t) * (0.55 + 0.45 * kickEnv);

    // Wide analog pad layer
    let padL = 0;
    let padR = 0;
    for (let n = 0; n < chordA.pad.length; n++) {
      const f = chordA.pad[n] * (1 - smoothBlend) + chordB.pad[n] * smoothBlend;
      const detune = 0.0028 * (n % 2 === 0 ? 1 : -1);
      padL += (Math.sin(2 * Math.PI * f * (1 - detune) * t) + 0.14 * Math.sin(2 * Math.PI * f * 2 * t)) * 0.15;
      padR += (Math.sin(2 * Math.PI * f * (1 + detune) * t) + 0.14 * Math.sin(2 * Math.PI * f * 2 * t)) * 0.15;
    }

    // Crisp 16th-note synth pluck arpeggio (low-passed for warmth, stereo ping-pong pan)
    const stepIndex = Math.floor(t / sixteenthSec);
    const stepPhase = (t - stepIndex * sixteenthSec) / sixteenthSec;
    const arpNoteFreq = chordA.arp[arpPattern[stepIndex % arpPattern.length]];
    const arpAttack = Math.min(1, stepPhase / 0.04);
    const arpDecay = Math.exp(-stepPhase * 4.6);
    const rawPluck =
      (Math.sin(2 * Math.PI * arpNoteFreq * t) +
        0.35 * Math.sin(2 * Math.PI * arpNoteFreq * 2 * t) * Math.exp(-stepPhase * 7)) *
      arpAttack *
      arpDecay *
      0.16;
    const cutoff = 950 + 1650 * Math.exp(-stepPhase * 5);
    const alpha = Math.min(0.45, (2 * Math.PI * cutoff) / SAMPLE_RATE);
    const pan = stepIndex % 2 === 0 ? 0.36 : 0.64;
    arpLpL += alpha * (rawPluck * (1 - pan) - arpLpL);
    arpLpR += alpha * (rawPluck * pan - arpLpR);

    const mixL = (sub + padL * pulse + arpLpL) * masterEnv;
    const mixR = (sub + padR * pulse + arpLpR) * masterEnv;
    left[i] = Math.tanh(mixL * 0.85) * 0.52;
    right[i] = Math.tanh(mixR * 0.85) * 0.52;
  }

  return writeStereoWav(outputPath, left, right);
}

/**
 * Resolves `sfx-click.wav` into `<projectOutDir>/media/audio/sfx-click.wav`.
 *
 * @param {{ assetsDir?: string, projectOutDir: string }} options
 * @returns {string}
 */
export function resolveClickSfx(options) {
  return resolveAudioAsset({
    filename: "sfx-click.wav",
    assetsDir: options.assetsDir,
    projectOutDir: options.projectOutDir,
    synthesizeFn: writeClickSfxWav,
  });
}

/**
 * Resolves `sfx-whoosh.wav` into `<projectOutDir>/media/audio/sfx-whoosh.wav`.
 *
 * @param {{ assetsDir?: string, projectOutDir: string }} options
 * @returns {string}
 */
export function resolveWhooshSfx(options) {
  return resolveAudioAsset({
    filename: "sfx-whoosh.wav",
    assetsDir: options.assetsDir,
    projectOutDir: options.projectOutDir,
    synthesizeFn: writeWhooshSfxWav,
  });
}

/**
 * Resolves `sfx-chime.wav` into `<projectOutDir>/media/audio/sfx-chime.wav`.
 *
 * @param {{ assetsDir?: string, projectOutDir: string }} options
 * @returns {string}
 */
export function resolveChimeSfx(options) {
  return resolveAudioAsset({
    filename: "sfx-chime.wav",
    assetsDir: options.assetsDir,
    projectOutDir: options.projectOutDir,
    synthesizeFn: writeChimeSfxWav,
  });
}

/**
 * Resolves `music-ambient.wav` into `<projectOutDir>/media/audio/music-ambient.wav`
 * matched to `durationMs`.
 *
 * @param {{ assetsDir?: string, projectOutDir: string, durationMs: number }} options
 * @returns {string}
 */
export function resolveAmbientPad(options) {
  return resolveAudioAsset({
    filename: "music-ambient.wav",
    assetsDir: options.assetsDir,
    projectOutDir: options.projectOutDir,
    synthesizeFn: (destPath) => writeAmbientPadWav(destPath, options.durationMs),
  });
}
