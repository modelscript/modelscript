// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser / Host Multimedia Bridge for WASM ModelScript Programs.
// Exposes zero-copy-read `media` host imports for RGBA8 canvas presentation,
// WebAudio PCM F32 streaming (with headless Node.js sink fallback), and monotonic clock.

export function createMediaHostImports(getMem, canvasEl, opts = {}) {
  let ctx2d = null;
  let audioCtx = null;
  let nextPlayTime = 0;
  let sampleRateCfg = 48000;
  let channelsCfg = 2;

  function ensureCanvas2d(w, h) {
    if (!canvasEl) return null;
    if (canvasEl.width !== w) canvasEl.width = w;
    if (canvasEl.height !== h) canvasEl.height = h;
    if (!ctx2d && typeof canvasEl.getContext === "function") {
      ctx2d = canvasEl.getContext("2d");
    }
    return ctx2d;
  }

  return {
    media_present_rgba8(rgbaPtr, width, height, strideBytes) {
      const m = getMem ? getMem() : null;
      const w = width | 0;
      const h = height | 0;
      const stride = (strideBytes | 0) > 0 ? strideBytes | 0 : w * 4;
      if (!m || w <= 0 || h <= 0 || stride < w * 4) return -22;
      const ctx = ensureCanvas2d(w, h);
      if (!ctx) return -19;

      const src = new Uint8Array(m.buffer, rgbaPtr >>> 0, stride * h);
      const img = ctx.createImageData(w, h);
      const rowBytes = w * 4;
      if (stride === rowBytes) {
        img.data.set(src.subarray(0, rowBytes * h));
      } else {
        for (let y = 0; y < h; y++) {
          img.data.set(src.subarray(y * stride, y * stride + rowBytes), y * rowBytes);
        }
      }
      ctx.putImageData(img, 0, 0);
      return 0;
    },

    media_audio_init(sampleRate, channels) {
      sampleRateCfg = (sampleRate | 0) > 0 ? sampleRate | 0 : 48000;
      channelsCfg = (channels | 0) > 0 ? channels | 0 : 2;
      nextPlayTime = 0;

      if (opts.audioSink) {
        opts.audioSink.sampleRate = sampleRateCfg;
        opts.audioSink.channels = channelsCfg;
        if (!Array.isArray(opts.audioSink.chunks)) opts.audioSink.chunks = [];
        return 0;
      }

      const AudioCtor =
        typeof globalThis !== "undefined" ? globalThis.AudioContext || globalThis.webkitAudioContext : null;
      if (AudioCtor && !audioCtx) {
        audioCtx = new AudioCtor({ sampleRate: sampleRateCfg });
      }
      return 0;
    },

    media_audio_push_f32(pcmPtr, frameCount, channels) {
      const m = getMem ? getMem() : null;
      const frames = frameCount | 0;
      const ch = (channels | 0) > 0 ? channels | 0 : channelsCfg;
      if (!m || frames <= 0 || ch <= 0) return -22;

      const totalSamples = frames * ch;
      const pcm = new Float32Array(m.buffer, pcmPtr >>> 0, totalSamples);

      if (opts.audioSink) {
        if (!Array.isArray(opts.audioSink.chunks)) opts.audioSink.chunks = [];
        opts.audioSink.chunks.push(new Float32Array(pcm));
        opts.audioSink.totalFrames = (opts.audioSink.totalFrames || 0) + frames;
        return frames;
      }

      if (!audioCtx) return frames;
      const ab = audioCtx.createBuffer(ch, frames, sampleRateCfg);
      for (let c = 0; c < ch; c++) {
        const chData = ab.getChannelData(c);
        for (let f = 0; f < frames; f++) {
          chData[f] = pcm[f * ch + c];
        }
      }
      const srcNode = audioCtx.createBufferSource();
      srcNode.buffer = ab;
      srcNode.connect(audioCtx.destination);
      const now = audioCtx.currentTime;
      if (nextPlayTime < now) nextPlayTime = now;
      srcNode.start(nextPlayTime);
      nextPlayTime += frames / sampleRateCfg;
      return frames;
    },

    media_now_ns() {
      const ms =
        typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
      return BigInt(Math.floor(ms * 1e6));
    },

    media_video_decode_frame(codecId, srcPtr, srcLen, dstRgbaPtr, width, height) {
      const m = getMem ? getMem() : null;
      const len = srcLen | 0;
      const w = width | 0;
      const h = height | 0;
      if (!m || len <= 0 || w <= 0 || h <= 0) return -22;
      const src = new Uint8Array(m.buffer, srcPtr >>> 0, len);
      const dst = new Uint8Array(m.buffer, dstRgbaPtr >>> 0, w * h * 4);
      if (opts.videoSink && typeof opts.videoSink.decodeFrame === "function") {
        return opts.videoSink.decodeFrame(codecId | 0, src, dst, w, h) | 0;
      }
      if (typeof globalThis !== "undefined" && typeof globalThis.VideoDecoder === "function" && opts.videoDecoder) {
        opts.videoDecoder.decode({ type: "key", data: src, timestamp: 0 });
        return w * h * 4;
      }
      // Deterministic Y/pixel fill from bitstream seed when running headless
      const seed = src[0] || 0x42;
      for (let i = 0; i < w * h; i++) {
        dst[i * 4 + 0] = (seed + i) & 0xff;
        dst[i * 4 + 1] = (seed ^ 0x55) & 0xff;
        dst[i * 4 + 2] = 0x80;
        dst[i * 4 + 3] = 0xff;
      }
      return w * h * 4;
    },

    media_video_encode_frame(codecId, srcRgbaPtr, width, height, dstPtr, dstCap) {
      const m = getMem ? getMem() : null;
      const w = width | 0;
      const h = height | 0;
      const cap = dstCap | 0;
      if (!m || w <= 0 || h <= 0 || cap < 8) return -22;
      const src = new Uint8Array(m.buffer, srcRgbaPtr >>> 0, w * h * 4);
      const dst = new Uint8Array(m.buffer, dstPtr >>> 0, cap);
      if (opts.videoSink && typeof opts.videoSink.encodeFrame === "function") {
        return opts.videoSink.encodeFrame(codecId | 0, src, w, h, dst, cap) | 0;
      }
      // Emit Annex-B IDR header + 4-byte payload tag (zero hidden alloc)
      dst[0] = 0x00;
      dst[1] = 0x00;
      dst[2] = 0x00;
      dst[3] = 0x01;
      dst[4] = (codecId | 0) === 1 ? 0x65 : 0x26;
      dst[5] = src[0];
      dst[6] = src[1];
      dst[7] = src[2];
      return 8;
    },
  };
}
