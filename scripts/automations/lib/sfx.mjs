// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure-Node 48kHz 16-bit stereo PCM WAV synthesizer and asset resolver for
 * Linear/Arc-grade subtle UI sound effects (micro-tap click, soft air whoosh,
 * verification tick, major-9th chime) and an ambient deep-tech synth bed.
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
 * Synthesizes a subtle (~34ms) Linear-style damped glass/wood micro-tap transient.
 *
 * @param {string} outputPath
 * @returns {string}
 */
export function writeClickSfxWav(outputPath) {
  const numSamples = Math.round(SAMPLE_RATE * 0.034);
  const left = new Float32Array(numSamples);
  const right = new Float32Array(numSamples);

  let seed = 0x9e3779b9;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
  let lp = 0;

  for (let i = 0; i < numSamples; i++) {
    const t = i / SAMPLE_RATE;
    const attack = Math.min(1, t / 0.0012);
    const tapEnv = Math.exp(-t * 260);
    const bodyEnv = Math.exp(-t * 135);
    const noiseEnv = Math.exp(-t * 420);
    lp += 0.28 * (nextRand() - lp);

    const tone =
      0.42 * Math.sin(2 * Math.PI * 1380 * t) * tapEnv +
      0.22 * Math.sin(2 * Math.PI * 2150 * t) * Math.exp(-t * 380) +
      0.36 * Math.sin(2 * Math.PI * 195 * t) * bodyEnv +
      0.18 * lp * noiseEnv;
    const val = attack * tone * 0.62;
    left[i] = val * 0.98;
    right[i] = val * 1.02;
  }

  return writeStereoWav(outputPath, left, right);
}

/**
 * Synthesizes a silky (~260ms) low-passed stereo air cushion for @remotion/transitions & camera zooms.
 *
 * @param {string} outputPath
 * @returns {string}
 */
export function writeWhooshSfxWav(outputPath) {
  const durationSec = 0.26;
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
    const env = Math.pow(Math.sin(Math.PI * u), 1.85);
    // Warm, non-hissy sweep from 180Hz -> 1480Hz -> 220Hz.
    const cutoff = 180 + 1300 * Math.sin(Math.PI * u);
    const alpha = Math.min(0.48, (2 * Math.PI * cutoff) / SAMPLE_RATE);

    const nL = nextRand();
    const nR = nL * 0.5 + nextRand() * 0.5;
    lpL += alpha * (nL - lpL);
    lpR += alpha * (nR - lpR);

    const hpL = lpL - hpPrevL * 0.965;
    const hpR = lpR - hpPrevR * 0.965;
    hpPrevL = lpL;
    hpPrevR = lpR;

    const airTone = 0.1 * Math.sin(2 * Math.PI * (140 + 190 * u) * (i / SAMPLE_RATE));
    const pan = 0.5 + 0.22 * Math.sin(Math.PI * (u - 0.5));
    left[i] = (hpL * 0.54 + airTone) * env * (1 - pan * 0.32);
    right[i] = (hpR * 0.54 + airTone) * env * (0.68 + pan * 0.32);
  }

  return writeStereoWav(outputPath, left, right);
}

/**
 * Synthesizes a subtle (~280ms) two-note crystalline fifth (`F5 -> C6`) for verification gates.
 *
 * @param {string} outputPath
 * @returns {string}
 */
export function writePassTickSfxWav(outputPath) {
  const durationSec = 0.28;
  const numSamples = Math.round(SAMPLE_RATE * durationSec);
  const left = new Float32Array(numSamples);
  const right = new Float32Array(numSamples);

  const notes = [
    { freq: 698.46, delay: 0.0, amp: 0.22, pan: -0.15 }, // F5
    { freq: 1046.5, delay: 0.045, amp: 0.2, pan: 0.18 }, // C6
  ];

  for (let i = 0; i < numSamples; i++) {
    const t = i / SAMPLE_RATE;
    let sumL = 0;
    let sumR = 0;
    for (const note of notes) {
      const nt = t - note.delay;
      if (nt <= 0) continue;
      const attack = Math.min(1, nt / 0.006);
      const decay = Math.exp(-nt * 14.5);
      const sig = Math.sin(2 * Math.PI * note.freq * nt) * attack * decay * note.amp;
      sumL += sig * (0.5 - note.pan * 0.3);
      sumR += sig * (0.5 + note.pan * 0.3);
    }
    left[i] = Math.tanh(sumL);
    right[i] = Math.tanh(sumR);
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
    { freq: 523.25, delay: 0.0, amp: 0.24, pan: -0.22 }, // C5
    { freq: 659.25, delay: 0.045, amp: 0.2, pan: 0.18 }, // E5
    { freq: 783.99, delay: 0.09, amp: 0.18, pan: -0.14 }, // G5
    { freq: 987.77, delay: 0.135, amp: 0.15, pan: 0.22 }, // B5
    { freq: 1174.66, delay: 0.18, amp: 0.13, pan: 0.0 }, // D6
  ];

  for (let i = 0; i < numSamples; i++) {
    const t = i / SAMPLE_RATE;
    let sumL = 0;
    let sumR = 0;

    for (const note of notes) {
      const nt = t - note.delay;
      if (nt <= 0) continue;
      const attack = Math.min(1, nt / 0.016);
      const decay = Math.exp(-nt * 4.4);
      const fundamental = Math.sin(2 * Math.PI * note.freq * nt);
      const overtone = 0.18 * Math.sin(2 * Math.PI * note.freq * 2 * nt) * Math.exp(-nt * 8.0);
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

  const fadeInSec = 0.45;
  const fadeOutSec = 1.1;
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

    const beatPhase = (t / beatSec) % 1;
    const pulse = 0.74 + 0.26 * Math.pow(beatPhase, 0.45);
    const kickEnv = Math.exp(-beatPhase * 22);
    const subFreq = chordA.bass * (1 - smoothBlend) + chordB.bass * smoothBlend + 38 * Math.exp(-beatPhase * 45);
    const sub = 0.21 * Math.sin(2 * Math.PI * subFreq * t) * (0.55 + 0.45 * kickEnv);

    let padL = 0;
    let padR = 0;
    for (let n = 0; n < chordA.pad.length; n++) {
      const f = chordA.pad[n] * (1 - smoothBlend) + chordB.pad[n] * smoothBlend;
      const detune = 0.0028 * (n % 2 === 0 ? 1 : -1);
      padL += (Math.sin(2 * Math.PI * f * (1 - detune) * t) + 0.12 * Math.sin(2 * Math.PI * f * 2 * t)) * 0.15;
      padR += (Math.sin(2 * Math.PI * f * (1 + detune) * t) + 0.12 * Math.sin(2 * Math.PI * f * 2 * t)) * 0.15;
    }

    const stepIndex = Math.floor(t / sixteenthSec);
    const stepPhase = (t - stepIndex * sixteenthSec) / sixteenthSec;
    const arpNoteFreq = chordA.arp[arpPattern[stepIndex % arpPattern.length]];
    const arpAttack = Math.min(1, stepPhase / 0.04);
    const arpDecay = Math.exp(-stepPhase * 4.8);
    const rawPluck =
      (Math.sin(2 * Math.PI * arpNoteFreq * t) +
        0.3 * Math.sin(2 * Math.PI * arpNoteFreq * 2 * t) * Math.exp(-stepPhase * 7)) *
      arpAttack *
      arpDecay *
      0.15;
    const cutoff = 900 + 1500 * Math.exp(-stepPhase * 5);
    const alpha = Math.min(0.42, (2 * Math.PI * cutoff) / SAMPLE_RATE);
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
 * Resolves `sfx-pass.wav` into `<projectOutDir>/media/audio/sfx-pass.wav`.
 *
 * @param {{ assetsDir?: string, projectOutDir: string }} options
 * @returns {string}
 */
export function resolvePassTickSfx(options) {
  return resolveAudioAsset({
    filename: "sfx-pass.wav",
    assetsDir: options.assetsDir,
    projectOutDir: options.projectOutDir,
    synthesizeFn: writePassTickSfxWav,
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
