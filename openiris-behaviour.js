// OpenAvatar behaviour: an OPTIONAL, dependency-free module that makes the avatar behave like a person in a conversation.
// It drives the viewer only through its motion-layer API (v.addLayer, see docs/CONTRACT.md "motion layers"); a viewer without that API gets a
// reduced stand-in (pose + held controls from the frame event). Nothing here runs unless a page creates it: the viewer alone behaves as before.
//
//   import { createBehaviour, parseTags, anchorCues } from "./openavatar-behaviour.js";
//   const b = createBehaviour(viewer, { persona: { seed: 7 } });
//   b.attachListener(analyserNodeOrAttendListener);     // the user's microphone level: listening, pauses, turn ends
//   b.think();                                           // the LLM is working (or automatic at the user's turn end with autoThink)
//   b.speak({ pcm, sampleRate, timings, cues });         // a reply clip is about to play: prosody, breaths, turn-end gaze are planned from it
//   b.on("turnyield", e => openMic());                   // her gaze returned to the user for the end of the reply
//   b.yield(); b.holdFloor(2); b.cue("smile"); b.setMood({ valence: 0.5 });
//
// States: idle / listening / thinking / speaking / yielding, automatic from the signals (clip playing, user level, LLM wait) or set by hand.
// Rules and numbers: working-docs/spikes/lifelike/ROADMAP.md section 3.1 (gaze shares, turn-start aversion, turn-end gaze return, blink rates,
// inbreaths, backchannel nods), 3.5 (energy-scaled vowels, breaths and sighs) and 3.6 (persona, LLM tags, reactions, presence, memory).
// Angles inside are DEGREES; the layer output converts to the viewer's radians. Signs as the viewer's (spikes/lf_core/API.md): gaze x+ = toward the
// picture's right, y+ = up, (0, 0) = the camera; +yaw turns the face toward the picture's LEFT (so a look to x+ goes with a negative yaw);
// +pitch lifts the chin; +roll tilts the top of the head toward the picture's left; a smaller zoom is closer (lean-in = negative zoom delta).

export const BEHAVIOUR_VERSION = 1;
export const STATES = ["idle", "listening", "thinking", "speaking", "yielding"];
const DEG = Math.PI / 180;
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const ss = x => { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); };
const bump = u => (u <= 0 || u >= 1 ? 0 : Math.sin(Math.PI * u) ** 2);         // raised cosine 0 -> 1 -> 0, zero velocity at both ends
const envelope = (t, dur, rise, fall) => (t <= 0 || t >= dur ? 0 : Math.min(ss(t / rise), ss((dur - t) / fall)));
const median = a => { if (!a.length) return 0; const s = Float64Array.from(a).sort(); const m = s.length >> 1; return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m]); };
const quant = (a, q) => { if (!a.length) return 0; const s = Float64Array.from(a).sort(); return s[clamp(Math.round(q * (s.length - 1)), 0, s.length - 1)]; };

// ------------------------------------------------------------------ random, noise, smoothing
export function seededRandom(seed = 1) {                         // mulberry32
  let s = (seed >>> 0) || 1;
  return () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
// band-limited noise: a few octaves of Catmull-Rom interpolated value noise. Never "arrives" at a target the way eased random retargets do.
export function makeNoise(rand, octaves) {
  const oct = octaves.map(o => ({ hz: o.hz, amp: o.amp, off: rand() * 100, k: [0, 0, 0, 0].map(() => rand() * 2 - 1), n: null }));
  const cr = (k, u) => { const [a, b, c, d] = k; return 0.5 * ((2 * b) + (-a + c) * u + (2 * a - 5 * b + 4 * c - d) * u * u + (-a + 3 * b - 3 * c + d) * u * u * u); };
  return t => {
    let s = 0;
    for (const o of oct) {
      const x = t * o.hz + o.off, i = Math.floor(x);
      if (o.n === null) o.n = i;
      while (o.n < i) { o.k.shift(); o.k.push(rand() * 2 - 1); o.n++; }
      s += o.amp * cr(o.k, x - i) / 1.15;                         // Catmull-Rom of uniform knots stays within about +-1.15
    }
    return s;
  };
}
// a follower with a bounded acceleration (deg/s^2) and no overshoot: what keeps the head's per-frame velocity change under the motion bound
export function makeFollower(amax, tau = 0.05) {
  let x = 0, v = 0;
  return {
    step(y, dt) {
      if (!(dt > 0)) return x;
      const e = y - x, ae = Math.abs(e), vd = Math.sign(e) * Math.min(ae / tau, Math.sqrt(2 * amax * ae));
      const a = clamp((vd - v) / dt, -amax, amax); v += a * dt; x += v * dt; return x;
    },
    get value() { return x; }, get velocity() { return v; }, reset(x0 = 0) { x = x0; v = 0; }
  };
}
// (spikes/lf_micro) a smooth follower: the target through a first-order pre-lag (preS), then a critically damped spring (time constant T, stepped
// exactly for any dt): a step in the target gives a bell-shaped speed with no acceleration step at its start; amax (deg/s^2) still bounds it.
export function makeSmoothFollower(amax, T = 0.06, preS = 0.03) {
  let x = 0, v = 0, y1 = null;
  return {
    step(y, dt) {
      if (!(dt > 0)) return x;
      if (y1 === null) y1 = x;
      y1 += (y - y1) * (1 - Math.exp(-dt / Math.max(1e-4, preS)));
      const w = 1 / T, e = x - y1, ex = Math.exp(-w * dt), v2 = (v - w * (v + w * e) * dt) * ex;
      const a = clamp((v2 - v) / dt, -amax, amax); v += a * dt; x += v * dt;   // semi-implicit: the per-frame velocity change is exactly a * dt (the bound)
      return x;
    },
    get value() { return x; }, get velocity() { return v; }, reset(x0 = 0) { x = x0; v = 0; y1 = null; }
  };
}

// ------------------------------------------------------------------ pitch (F0): McLeod normalised square difference, own code
// x: a frame of samples (any length >= 2 periods of fmin), sr: its rate. Returns { f0 (Hz, 0 = none), clarity (0..1) }.
export function pitchMcLeod(x, sr, fmin = 70, fmax = 420, k = 0.9, scratch = null) {   // scratch: an optional reused Float64Array (>= tmax + 2)
  const n = x.length, tmin = Math.max(2, Math.floor(sr / fmax)), tmax = Math.min(Math.ceil(sr / fmin), n - 2);
  if (tmax <= tmin) return { f0: 0, clarity: 0 };
  const nsdf = scratch && scratch.length >= tmax + 2 ? scratch : new Float64Array(tmax + 2);
  let m = 0; for (let i = 0; i < n; i++) m += 2 * x[i] * x[i];
  if (m < 1e-10) return { f0: 0, clarity: 0 };
  for (let tau = 0; tau <= tmax + 1; tau++) {
    let r = 0, i = 0; const L = n - tau;                            // unrolled, same order of additions (bit-identical)
    for (; i + 3 < L; i += 4) { r += x[i] * x[i + tau]; r += x[i + 1] * x[i + 1 + tau]; r += x[i + 2] * x[i + 2 + tau]; r += x[i + 3] * x[i + 3 + tau]; }
    for (; i < L; i++) r += x[i] * x[i + tau];
    nsdf[tau] = m > 0 ? 2 * r / m : 0;
    m -= x[n - 1 - tau] * x[n - 1 - tau] + x[tau] * x[tau];      // m(tau + 1)
  }
  // key maxima: the highest point of each positive lobe after the first negative-going zero crossing
  const keys = []; let t = 1;
  while (t < tmax && nsdf[t] > 0) t++;                            // leave the lobe at lag 0
  while (t <= tmax) {
    while (t <= tmax && nsdf[t] <= 0) t++;
    let best = -1, bi = -1;
    while (t <= tmax && nsdf[t] > 0) { if (nsdf[t] > best) { best = nsdf[t]; bi = t; } t++; }
    if (bi >= tmin) keys.push(bi);
  }
  if (!keys.length) return { f0: 0, clarity: 0 };
  let top = 0; for (const i of keys) top = Math.max(top, nsdf[i]);
  const pick = keys.find(i => nsdf[i] >= k * top);
  const a = nsdf[pick - 1], b = nsdf[pick], c = nsdf[pick + 1], den = a - 2 * b + c;
  const off = Math.abs(den) > 1e-12 ? clamp(0.5 * (a - c) / den, -0.5, 0.5) : 0;
  return { f0: sr / (pick + off), clarity: clamp(b - 0.25 * (a - c) * off, 0, 1) };
}

// ------------------------------------------------------------------ whole-clip analysis (timed clips: done before / as the clip starts)
// pcm: Float32Array mono; sr: rate; opts.timings: character timings [{char, start, end}] of the clip (optional); opts.nonSpeech: the aligner's
// [{start, end}] (optional). Returns per-frame arrays at `hop` s plus events: accents (pitch / energy peaks), phrase ends, pauses, non-speech.
const PUNCT = /[.,!?;:…—-]/;
// (lf_iriscode) speed: 90 % of the time is the pitch search. It now runs only on frames loud enough to count as voiced (db > maxDb - 32; quieter
// frames are never voiced, so every event and z-score is unchanged; their f0 / clarity read 0). The work is a generator (analyseClipSteps) so
// analyseClipAsync can slice it or run it in a worker; analyseClip runs it straight through (same code, same numbers).
export function analyseClip(pcm, sr, opts = {}) { const g = analyseClipSteps(pcm, sr, opts); let r = g.next(); while (!r.done) r = g.next(); return r.value; }
export function* analyseClipSteps(pcm, sr, opts = {}, sliceFrames = 64) {
  const hop = opts.hop || 0.01, dsr = 8000, dec = Math.max(1, Math.round(sr / dsr)), rate = sr / dec;
  const ds = new Float32Array(Math.floor(pcm.length / dec));       // box-filtered downsample: enough for F0 up to 420 Hz
  for (let i = 0; i < ds.length; i++) { let s = 0; for (let j = 0; j < dec; j++) s += pcm[i * dec + j]; ds[i] = s / dec; }
  const N = Math.max(1, Math.floor(pcm.length / sr / hop)), db = new Float32Array(N), f0 = new Float32Array(N), clar = new Float32Array(N);
  const rw = Math.round(0.03 * sr), fw = Math.round(0.04 * rate), frame = new Float64Array(fw);   // float64: the same values (from float32), faster reads
  for (let f = 0; f < N; f++) {
    const c = Math.round((f + 0.5) * hop * sr); let e = 0, k = 0;
    for (let i = Math.max(0, c - (rw >> 1)); i < Math.min(pcm.length, c + (rw >> 1)); i++) { e += pcm[i] * pcm[i]; k++; }
    db[f] = 10 * Math.log10(k ? e / k + 1e-12 : 1e-12);
  }
  let maxDb = -120; for (let f = 0; f < N; f++) if (db[f] > maxDb) maxDb = db[f];   // = Math.max(-120, ...db) without the spread (long clips)
  const nsdf = new Float64Array(Math.ceil(rate / 70) + 2);
  for (let f = 0; f < N; f++) {
    if (f && sliceFrames && f % sliceFrames === 0) yield f / N;
    if (!(db[f] > maxDb - 32)) continue;                            // never voiced (see below): f0 = clarity = 0
    const cd = Math.round((f + 0.5) * hop * rate) - (fw >> 1);
    for (let i = 0; i < fw; i++) { const j = cd + i; frame[i] = j >= 0 && j < ds.length ? ds[j] : 0; }
    const p = pitchMcLeod(frame, rate, 70, 420, 0.9, nsdf); f0[f] = p.f0; clar[f] = p.clarity;
  }
  const floorDb = Math.max(quant(Array.from(db), 0.05), maxDb - 60);
  const voiced = new Uint8Array(N); for (let f = 0; f < N; f++) voiced[f] = clar[f] > 0.7 && f0[f] > 0 && db[f] > maxDb - 32 ? 1 : 0;
  // octave-jump guard: a voiced frame more than 7 semitones from the median of its voiced neighbours (+-60 ms) is dropped
  const st = new Float32Array(N); for (let f = 0; f < N; f++) st[f] = voiced[f] ? 12 * Math.log2(f0[f] / 100) : NaN;
  for (let f = 0; f < N; f++) if (voiced[f]) { const nb = []; for (let g = Math.max(0, f - 6); g <= Math.min(N - 1, f + 6); g++) if (voiced[g]) nb.push(st[g]); if (Math.abs(st[f] - median(nb)) > 7) { voiced[f] = 0; st[f] = NaN; } }
  const vst = [], vdb = []; for (let f = 0; f < N; f++) if (voiced[f]) { vst.push(st[f]); vdb.push(db[f]); }
  const stMed = median(vst), stSpread = Math.max(1.5, (quant(vst, 0.84) - quant(vst, 0.16)) / 2), dbMed = vst.length ? median(vdb) : maxDb - 10, dbSpread = Math.max(3, (quant(vdb, 0.84) - quant(vdb, 0.16)) / 2);
  // smoothed z-scores: pitch held through unvoiced gaps (decaying to 0), energy over all frames
  const f0z = new Float32Array(N), ez = new Float32Array(N); let last = 0;
  for (let f = 0; f < N; f++) { if (voiced[f]) last = (st[f] - stMed) / stSpread; else last *= 0.92; f0z[f] = last; ez[f] = (db[f] - dbMed) / dbSpread; }
  const smooth = (a, w) => { const o = new Float32Array(a.length); for (let f = 0; f < a.length; f++) { let s = 0, k = 0; for (let g = Math.max(0, f - w); g <= Math.min(a.length - 1, f + w); g++) { s += a[g]; k++; } o[f] = s / k; } return o; };
  const f0zS = smooth(f0z, 4), ezS = smooth(ez, 3);
  // speech span
  let sStart = 0, sEnd = N * hop;
  const loud = f => db[f] > maxDb - 30;
  { let a = 0; while (a < N && !loud(a)) a++; let b = N - 1; while (b > 0 && !loud(b)) b--; sStart = a * hop; sEnd = (b + 1) * hop; }
  const T = Array.isArray(opts.timings) ? opts.timings.filter(c => c && Number.isFinite(c.start)) : null;
  const letters = T ? T.filter(c => /[\p{L}\p{N}]/u.test(c.char || "")) : [];
  if (letters.length) { sStart = letters[0].start; sEnd = letters[letters.length - 1].end; }
  // pauses inside the speech: from the timings (gaps between letters >= 0.18 s) or from the level (>= 0.18 s under maxDb - 30)
  const pauses = [];
  if (letters.length) { for (let i = 1; i < letters.length; i++) { const g0 = letters[i - 1].end, g1 = letters[i].start; if (g1 - g0 >= 0.18) pauses.push({ t0: g0, t1: g1 }); } }
  else { let r0 = -1; for (let f = Math.round(sStart / hop); f <= Math.round(sEnd / hop) && f < N; f++) { const q = !loud(f); if (q && r0 < 0) r0 = f; if (!q && r0 >= 0) { if ((f - r0) * hop >= 0.18) pauses.push({ t0: r0 * hop, t1: f * hop }); r0 = -1; } } }
  // phrase ends: punctuation in the timings, else the pauses
  const phraseEnds = [];
  if (T) { for (let i = 0; i < T.length; i++) if (PUNCT.test(T[i].char || "")) { let j = i - 1; while (j >= 0 && !/[\p{L}\p{N}]/u.test(T[j].char || "")) j--; if (j >= 0) { const t = T[j].end; if (!phraseEnds.length || t - phraseEnds[phraseEnds.length - 1] > 0.3) phraseEnds.push(t); } } }
  for (const p of pauses) if (!phraseEnds.some(t => Math.abs(t - p.t0) < 0.25)) phraseEnds.push(p.t0);
  phraseEnds.sort((a, b) => a - b);
  // accents: local maxima of 0.6 pitch + 0.4 energy inside voiced speech, >= 0.35 s apart
  const score = new Float32Array(N); for (let f = 0; f < N; f++) score[f] = voiced[f] || (f > 0 && voiced[f - 1]) ? 0.6 * f0zS[f] + 0.4 * ezS[f] : -9;
  const accents = [];
  for (let f = 3; f < N - 3; f++) {
    const s = score[f]; if (s < 0.45) continue; let isMax = true;
    for (let g = f - 15; g <= f + 15; g++) if (g !== f && g >= 0 && g < N && score[g] > s) { isMax = false; break; }
    if (!isMax) continue;
    const t = f * hop, prev = accents[accents.length - 1];
    if (prev && t - prev.t < 0.35) { if (s > prev.s) accents[accents.length - 1] = { t, s, f0z: f0zS[f], ez: ezS[f] }; continue; }
    accents.push({ t, s, f0z: f0zS[f], ez: ezS[f] });
  }
  const sTop = quant(accents.map(a => a.s), 0.7);
  for (const a of accents) a.big = a.s >= sTop && a.f0z > 0.8;      // the larger pitch peaks (a minority): brow candidates
  // non-speech (breath / sigh): the aligner's list, or louder-than-silence, unvoiced stretches inside pauses and before the first sound
  const nsIn = Array.isArray(opts.nonSpeech) ? opts.nonSpeech.map(x => ({ start: x.start, end: x.end })) : [];
  if (!nsIn.length) {
    const spans = [{ t0: 0, t1: sStart }, ...pauses, { t0: sEnd, t1: N * hop }];
    for (const p of spans) { let r0 = -1; const f0_ = Math.round(p.t0 / hop), f1_ = Math.min(N, Math.round(p.t1 / hop)); for (let f = f0_; f <= f1_; f++) { const on = f < f1_ && db[f] > floorDb + 14 && db[f] > maxDb - 45; if (on && r0 < 0) r0 = f; if (!on && r0 >= 0) { if ((f - r0) * hop >= 0.12) nsIn.push({ start: r0 * hop, end: f * hop }); r0 = -1; } } }
  }
  const nonSpeech = nsIn.map(x => {
    const a = Math.max(0, Math.round(x.start / hop)), b = Math.min(N, Math.round(x.end / hop)); let vo = 0, pk = -120; for (let f = a; f < b; f++) { vo += voiced[f]; pk = Math.max(pk, db[f]); }
    const dur = x.end - x.start, kind = dur >= 0.45 && (vo >= 3 || pk > maxDb - 18) ? "sigh" : "breath";
    return { start: x.start, end: x.end, kind };
  });
  return withAnalysisAt({ hop, n: N, duration: pcm.length / sr, db, f0, clarity: clar, voiced, f0z: f0zS, ez: ezS, stMedian: stMed, stSpread, dbMedian: dbMed, dbSpread, maxDb, floorDb,
    speechStart: sStart, speechEnd: sEnd, pauses, phraseEnds, accents, nonSpeech });
}
// the lookup closures of an analysis (also used to rebuild one that came back from a worker as plain data)
function withAnalysisAt(A) {
  const N = A.n, hop = A.hop, f0zS = A.f0z, ezS = A.ez, voiced = A.voiced;
  const at = (arr, t) => { const f = clamp(t / hop, 0, N - 1), i = Math.floor(f), u = f - i; return i + 1 < N ? arr[i] * (1 - u) + arr[i + 1] * u : arr[i]; };
  A.f0zAt = t => at(f0zS, t); A.ezAt = t => at(ezS, t); A.voicedAt = t => voiced[clamp(Math.round(t / hop), 0, N - 1)] === 1;
  return A;
}
// (lf_iriscode) the same analysis off the main thread: in a module worker when the page can start one (o.worker !== false), else in slices of
// <= o.sliceMs (default 4) between frames. Resolves to exactly what analyseClip returns. The pcm is copied, never transferred.
let anaWorker = null, anaSeq = 0; const anaWait = new Map();
function getAnaWorker() {
  if (anaWorker !== null) return anaWorker || null;
  try {
    if (typeof Worker !== "function" || typeof window === "undefined") throw 0;
    const w = new Worker(new URL(import.meta.url), { type: "module" });
    w.onmessage = e => { const d = e.data || {}, q = anaWait.get(d.oaAnalysed); if (!q) return; anaWait.delete(d.oaAnalysed); d.error ? q.fail(d.error) : q.ok(withAnalysisAt(d.res)); };
    w.onerror = ev => { anaWorker = false; for (const q of anaWait.values()) q.fallback(); anaWait.clear(); if (ev && ev.preventDefault) ev.preventDefault(); };
    anaWorker = w;
  } catch (e) { anaWorker = false; }
  return anaWorker || null;
}
const nextTick = () => new Promise(r => (typeof MessageChannel === "function" ? (() => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); r(); }; c.port2.postMessage(0); })() : setTimeout(r, 0)));
async function analyseSliced(pcm, sr, opts, sliceMs) {
  const g = analyseClipSteps(pcm, sr, opts, 8); let r, t0 = performance.now();
  for (;;) { r = g.next(); if (r.done) return r.value; if (performance.now() - t0 >= sliceMs) { await nextTick(); t0 = performance.now(); } }
}
export function analyseClipAsync(pcm, sr, opts = {}, o = {}) {
  const sliceMs = o.sliceMs ?? 4, plain = { hop: opts.hop, timings: opts.timings, nonSpeech: opts.nonSpeech };
  const w = o.worker === false ? null : getAnaWorker();
  if (!w) return analyseSliced(pcm, sr, plain, sliceMs);
  return new Promise((ok, fail) => {
    const id = ++anaSeq; anaWait.set(id, { ok, fail, fallback: () => analyseSliced(pcm, sr, plain, sliceMs).then(ok, fail) });
    try { w.postMessage({ oaAnalyse: id, pcm, sr, opts: JSON.parse(JSON.stringify(plain)) }); } catch (e) { anaWait.delete(id); analyseSliced(pcm, sr, plain, sliceMs).then(ok, fail); }
  });
}
// the worker side: this module loaded as a module worker answers analysis requests (and nothing else)
if (typeof window === "undefined" && typeof self !== "undefined" && typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope && typeof self.postMessage === "function") {
  self.addEventListener("message", e => {
    const d = e.data; if (!d || !d.oaAnalyse) return;
    try { const A = analyseClip(d.pcm, d.sr, d.opts || {}); delete A.f0zAt; delete A.ezAt; delete A.voicedAt;
      self.postMessage({ oaAnalysed: d.oaAnalyse, res: A }, [A.db.buffer, A.f0.buffer, A.clarity.buffer, A.voiced.buffer, A.f0z.buffer, A.ez.buffer]); }
    catch (err) { self.postMessage({ oaAnalysed: d.oaAnalyse, error: String(err && err.message || err) }); }
  });
}

// (lf_iriscode) band levels for the echo gate: 8 bands 200-4000 Hz (dB of the mean Hann-windowed power per bin), radix-2 FFT, own code
export const ECHO_BANDS = [200, 300, 450, 650, 950, 1400, 2000, 2800, 4000];
const fftCache = new Map();
function fftPlan(n) {
  let P = fftCache.get(n); if (P) return P;
  const rev = new Uint32Array(n), bits = Math.log2(n); for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; }
  const c = new Float64Array(n / 2), s = new Float64Array(n / 2); for (let i = 0; i < n / 2; i++) { c[i] = Math.cos(2 * Math.PI * i / n); s[i] = -Math.sin(2 * Math.PI * i / n); }
  const w = new Float64Array(n); let ws = 0; for (let i = 0; i < n; i++) { w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n); ws += w[i] * w[i]; }
  P = { rev, c, s, w, ws, re: new Float64Array(n), im: new Float64Array(n) }; fftCache.set(n, P); return P;
}
export function bandLevels(x, start, len, sr, edges = ECHO_BANDS, out = null) {   // samples x[start .. start+len) (zero outside), any rate
  let n = 1; while (n < len) n <<= 1; const P = fftPlan(n), re = P.re, im = P.im;
  for (let i = 0; i < n; i++) { const j = start + i, v = i < len && j >= 0 && j < x.length ? x[j] : 0; re[P.rev[i]] = v * P.w[i]; im[P.rev[i]] = 0; }
  for (let size = 2; size <= n; size <<= 1) { const h = size >> 1, st = n / size;
    for (let i = 0; i < n; i += size) for (let k = 0; k < h; k++) { const a = i + k, b = a + h, wr = P.c[k * st], wi = P.s[k * st], tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr; re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti; } }
  const nb = edges.length - 1, o = out || new Float32Array(nb), hz = sr / n;
  for (let b = 0; b < nb; b++) { const k0 = Math.max(1, Math.round(edges[b] / hz)), k1 = Math.max(k0 + 1, Math.round(edges[b + 1] / hz)); let e = 0; for (let k = k0; k < k1 && k < n / 2; k++) e += re[k] * re[k] + im[k] * im[k]; o[b] = 10 * Math.log10(e / (k1 - k0) / P.ws + 1e-12); }
  return o;
}

// ------------------------------------------------------------------ LLM expression tags (section 3.6.2)
export const LEGACY_TAGS = ["smile", "thinks", "brow", "frown", "glance", "nod", "shake", "grin", "wide", "wink", "laugh"];
// composites (spikes/lf_micro): warm = eye smile + smile + a hint of brow; curious = brow + eyes a touch wide + a small tilt; concern = inner brows up
// + a little frown; surprise = wide eyes + brows + lips part; sad = sadness for a phrase; hmm = a thinking glance + lips pressed + a faint frown
export const TAGS = [...LEGACY_TAGS, "warm", "curious", "concern", "surprise", "sad", "hmm"];
// "That's a good question. [thinks] I'd start with... [smile] the boring answer." -> { text (what goes to TTS), tags: [{ name, index }] }
// index = position in the CLEAN text the tag stood before. Unknown [words] are left in the text. opts.tags: the vocabulary (LEGACY_TAGS = before 2026-11-26).
export function parseTags(text, opts = {}) {
  const vocab = Array.isArray(opts.tags) ? opts.tags : TAGS;
  const tags = []; let out = "", i = 0; const s = String(text || ""), re = /\[([a-zA-Z]+)\]/g; let m;
  while ((m = re.exec(s))) {
    const name = m[1].toLowerCase(); if (!vocab.includes(name)) continue;
    out += s.slice(i, m.index); i = m.index + m[0].length;
    if (out.endsWith(" ") && s[i] === " ") i++;                    // "a [smile] b" -> "a b"
    tags.push({ name, index: out.length });
  }
  out += s.slice(i);
  const lead = out.length - out.replace(/^\s+/, "").length; out = out.trim();
  for (const t of tags) t.index = clamp(t.index - lead, 0, out.length);
  return { text: out, tags };
}
// tags -> cues in CLIP time: each tag lands on the start of the next word (the "neighbouring word"); a tag at the end lands on the last letter.
// timings: character timings of the clean text, as the TTS service returns them ({char, start, end}).
export function anchorCues(tags, timings) {
  const T = Array.isArray(timings) ? timings : [], out = [];
  for (const tg of tags || []) {
    let k = tg.index; while (k < T.length && !/[\p{L}\p{N}]/u.test(T[k].char || "")) k++;
    let t;
    if (k < T.length) t = T[k].start; else { let j = Math.min(T.length, tg.index) - 1; while (j >= 0 && !/[\p{L}\p{N}]/u.test(T[j].char || "")) j--; t = j >= 0 ? T[j].end : 0; }
    // the word's end and the end of its phrase (next punctuation) for cues that last through a phrase
    let we = k; while (we < T.length && /[\p{L}\p{N}']/u.test(T[we].char || "")) we++;
    let pe = k; while (pe < T.length && !/[.!?;:,]/.test(T[pe].char || "")) pe++;
    const wordEnd = we > k && T[we - 1] ? T[we - 1].end : t + 0.3, phraseEnd = T[Math.min(pe, T.length) - 1] ? T[Math.min(pe, T.length) - 1].end : wordEnd;
    out.push({ name: tg.name, t, wordEnd, phraseEnd, index: tg.index });
  }
  return out;
}

// ------------------------------------------------------------------ word-level micro-expression cues (spikes/lf_micro)
// Small English word lists: a fleeting eye smile on positive words, a flicker of concern on negative ones, a brow flash on the last word of a
// question, a lip press before an answer that opens with a hedge. Content words only; an LLM tag on the same word wins (tags are stronger).
export const MICRO_WORDS = {
  pos: ["good", "great", "glad", "happy", "love", "lovely", "nice", "wonderful", "fantastic", "amazing", "awesome", "excellent", "perfect", "fun", "funny",
        "thanks", "thank", "welcome", "enjoy", "enjoyed", "beautiful", "brilliant", "delighted", "pleased", "congratulations", "exciting", "excited", "worked", "yay", "cool"],
  neg: ["sorry", "unfortunately", "sadly", "afraid", "problem", "problems", "failed", "fail", "fails", "broken", "worry", "worried", "difficult", "hard", "wrong",
        "bad", "error", "errors", "lost", "miss", "missed", "timeout", "crash", "crashed", "trouble", "pain", "sad", "tough", "issue", "issues"],
  hedge: ["well", "hmm", "um", "uh", "honestly", "actually", "maybe", "perhaps", "so", "look", "okay", "ok"]
};
// words of character timings: [{ text, lower, start, end, i0, i1, sentEnd: "." | "?" | "!" | null (punctuation right after the word) }]
export function timingWords(timings) {
  const T = Array.isArray(timings) ? timings : [], out = []; let i = 0;
  const isL = c => /[\p{L}\p{N}']/u.test((c && c.char) || "");
  while (i < T.length) {
    if (!isL(T[i])) { i++; continue; }
    let j = i; while (j < T.length && isL(T[j])) j++;
    const text = T.slice(i, j).map(c => c.char).join(""); let k = j; while (k < T.length && /\s/.test(T[k].char || "")) k++;
    const p = k < T.length && /[.?!,;:]/.test(T[k].char || "") ? T[k].char : (j < T.length && /[.?!,;:]/.test(T[j].char || "") ? T[j].char : null);
    out.push({ text, lower: text.toLowerCase().replace(/'s$/, ""), start: T[i].start, end: T[j - 1].end, i0: i, i1: j, sentEnd: p });
    i = j;
  }
  return out;
}
// HEARD TEXT (spikes/lf_duplex): how far a reply got at clip time tc (s). src = character timings [{char, start, end}] (ElevenLabs) or words
// [{word | text, start, end}]. -> { spokenText: the words fully spoken (with the punctuation that followed them and was reached), cutWord: the word being
// said at tc (null in a gap), heardText: spokenText + the cut word, remainingText: everything after spokenText (starts with the cut word, so spokenText
// + " " + remainingText = the whole text), wordsSpoken, wordsTotal, complete, atS: tc }. Pure; null when there is nothing timed.
export function heardSoFar(src, tc) {
  if (!Array.isArray(src) || !src.length || !Number.isFinite(tc)) return null;
  let text, W;
  if (src[0] && "char" in src[0]) { text = src.map(c => String(c.char ?? "")).join(""); const off = []; let n = 0; for (const c of src) { off.push(n); n += String(c.char ?? "").length; } off.push(n);
    W = timingWords(src).map(w => ({ text: w.text, start: w.start, end: w.end, a: off[w.i0], z: off[w.i1], i1: w.i1 }));
    for (const w of W) { let k = w.i1; while (k < src.length && /^[.?!,;:)"'\u2019\u201d]$/u.test(String(src[k].char ?? "")) && +src[k].start <= tc) k++; w.zp = off[k]; } }
  else { const ws = src.map(w => ({ text: String(w.word ?? w.text ?? "").trim(), start: +w.start, end: +w.end })).filter(w => w.text && Number.isFinite(w.start)); let n = 0; text = "";
    W = ws.map((w, i) => { if (i) { text += " "; n++; } const a = n; text += w.text; n += w.text.length; return { ...w, end: Number.isFinite(w.end) ? w.end : w.start, a, z: n, zp: n }; }); }
  if (!W.length) return null;
  let k = 0; while (k < W.length && W[k].end <= tc) k++;            // W[0..k) fully spoken
  const cut = k < W.length && W[k].start <= tc ? W[k] : null, spokenEnd = k ? W[k - 1].zp : 0;
  const spokenText = text.slice(0, spokenEnd).trim(), heardText = cut ? text.slice(0, cut.z).trim() : spokenText, remainingText = text.slice(spokenEnd).trim();
  return { spokenText, cutWord: cut ? cut.text : null, heardText, remainingText, wordsSpoken: k, wordsTotal: W.length, complete: k === W.length, atS: tc };
}
// -> [{ t, kind: "pos" | "neg" | "question" , word }] plus { hedge: first-word start or null }
export function microWordCues(timings, lists = MICRO_WORDS) {
  const W = timingWords(timings), ev = []; if (!W.length) return { ev, hedge: null, start: null };
  const P = new Set(lists.pos), N = new Set(lists.neg);
  for (let k = 0; k < W.length; k++) {
    const w = W[k];
    if (P.has(w.lower)) ev.push({ t: w.start, kind: "pos", word: w.text });
    else if (N.has(w.lower)) ev.push({ t: w.start, kind: "neg", word: w.text });
    if (w.sentEnd === "?") ev.push({ t: w.start, kind: "question", word: w.text });
  }
  const f = W[0].lower, hedge = lists.hedge.includes(f) && (W[0].sentEnd === "," || ["hmm", "um", "uh"].includes(f)) ? W[0].start : null;   // "Well, ..." yes, "Well done" no
  return { ev: ev.sort((a, b) => a.t - b.t), hedge, start: W[0].start };
}

// ------------------------------------------------------------------ persona (section 3.6.1): a seed plus a dozen numbers
export const DEFAULT_PERSONA = {
  seed: 1,
  thinkDir: "up-left",          // where she looks when thinking: up-left | up-right | left | right (always the same: a recognisable habit)
  tiltSide: "right",            // listening head tilt side (image side), changes rarely
  tiltDeg: 4,                   // listening tilt (roll); probes clean to +-8, kept <= 6
  nodStyle: "single",           // single | double backchannel nods
  nodDeg: 2.6,                  // backchannel nod depth (chin down), cap 3 (throat flecks below -3)
  backchannel: 0.75,            // chance of a nod at a qualifying user pause
  blinkScale: 1,                // x on blink rates
  smileFadeS: 1.4,              // how quickly a smile fades
  smileBase: 0.05,              // resting smile
  leanIn: 0.03,                 // zoom when the user talks for a while
  aversionDeg: 9,               // size of a speaking aversion
  expressiveness: 1,            // x on prosody head motion and cue sizes
  signature: "slowBlinkHalfSmile",   // her tell: a slow blink + half smile (before a joke lands, after "got it")
  gazeShare: { listening: 0.7, speaking: 0.42 }
};
export function makePersona(seed = 1, over = {}) {
  const r = seededRandom(seed * 7919 + 13), pick = a => a[Math.floor(r() * a.length)];
  const p = { ...DEFAULT_PERSONA, seed,
    thinkDir: pick(["up-left", "up-right", "up-left", "up-right", "left", "right"]), tiltSide: pick(["left", "right"]),
    nodStyle: r() < 0.35 ? "double" : "single", nodDeg: 2.2 + r() * 0.8, backchannel: 0.6 + r() * 0.3, blinkScale: 0.85 + r() * 0.3,
    smileFadeS: 1 + r() * 0.9, smileBase: 0.03 + r() * 0.05, leanIn: 0.02 + r() * 0.015, aversionDeg: 7 + r() * 4, tiltDeg: 3.2 + r() * 1.6,
    expressiveness: 0.85 + r() * 0.3 };
  if (seed === DEFAULT_PERSONA.seed && !Object.keys(over).length) return { ...DEFAULT_PERSONA };
  return { ...p, ...over, gazeShare: { ...DEFAULT_PERSONA.gazeShare, ...(over.gazeShare || {}) } };
}

// ------------------------------------------------------------------ the user's voice without ATTEND: level, pauses, turn ends from an AnalyserNode
// feed(dbfs, dt, t) per frame -> events [{type: "speechstart"|"pause"|"speechend"|"turnend", t, t0}] ; level 0..1
export function createVoiceDetector(o = {}) {
  const onDb = o.onDb ?? 10, minDb = o.minDb ?? -58, pauseS = o.pauseS ?? 0.25, turnEndS = o.turnEndS ?? 0.7, startS = o.startS ?? 0.08;
  let floor = -70, voice = false, run = 0, silentSince = -1, turnStart = -1, inTurn = false, pauseSent = false, ended = true, lastVoice = -9, level = 0;
  return {
    get level() { return level; }, get speaking() { return voice; }, get inTurn() { return inTurn; }, get turnStart() { return turnStart; }, get floor() { return floor; },
    feed(dbv, dt, t) {
      const ev = [];
      floor = dbv < floor ? dbv : Math.min(floor + 3 * dt, dbv);     // follows the quiet parts down at once, up at 3 dB/s
      floor = Math.max(floor, -90);
      const above = dbv > floor + onDb && dbv > minDb;
      level = clamp((dbv - floor - 6) / 30, 0, 1) * (dbv > minDb ? 1 : 0);
      if (above) { run += dt; if (!voice && run >= startS) { voice = true; const t0 = t - run; if (!inTurn) { inTurn = true; turnStart = t0; } ev.push({ type: "speechstart", t, t0, resumed: !ended }); ended = false; pauseSent = false; silentSince = -1; } if (voice) lastVoice = t; }
      else { run = 0; if (voice) { voice = false; silentSince = t; ev.push({ type: "speechend", t, t0: t }); } }
      if (!voice && inTurn && silentSince >= 0) {
        const q = t - silentSince;
        if (!pauseSent && q >= pauseS) { pauseSent = true; ev.push({ type: "pause", t, t0: silentSince, turnLen: silentSince - turnStart }); }
        if (q >= turnEndS) { inTurn = false; ended = true; ev.push({ type: "turnend", t, t0: silentSince, turnLen: silentSince - turnStart }); }
      }
      return ev;
    }
  };
}

// ------------------------------------------------------------------ defaults
export const DEFAULT_BEHAVIOUR = {
  autoThink: true,              // the user's turn end starts "thinking" by itself (a host with an LLM may call think() instead)
  autoYield: false,             // barge-in: yield() by itself when the user talks over her (the host usually also stops the audio)
  // DUCK-THEN-YIELD barge-in (spikes/lf_duplex), off unless enabled (createBehaviour(v, { bargeIn: { duck: 0.25, confirmMs: 300 } })). The user's voice
  // onset while she speaks ducks her output at once (gain `duck` over `duckS`); if the voice is still on `confirmS` later, with at least minVoicedShare
  // of that window voiced, she is paused and yields (the yield reaction + "yielded" with the heard text); a cough / click (voice gone for
  // rejectSilenceS, or too little voice) restores the gain over restoreS and she carries on; no new duck for cooldownS after a rejection.
  // When enabled it replaces autoYield. Needs an echo-cancelled mic (or headphones): her own voice heard as the user's would duck her.
  bargeIn: { enabled: false, duck: 0.25, duckS: 0.07, confirmS: 0.3, minVoicedShare: 0.6, rejectSilenceS: 0.15, restoreS: 0.25, cooldownS: 0.8, pause: true },
  analysisAsync: false,         // (lf_iriscode) true: speak({ pcm }) analyses the clip off the main thread (worker / slices); the plan lands a few frames in
  // ECHO GATE for barge-in (spikes/lf_iriscode), off unless enabled (createBehaviour(v, { bargeIn: true, echoGate: true })): for a mic WITHOUT echo
  // cancellation. Her own output is known (the clip's level at the clip clock x the output gain), so the gate learns how her voice comes back into the
  // mic (delay, coupling, room decay: lag search on the level envelopes while she talks alone) and lets the user's voice count during her speech only
  // where the mic is marginDb above that predicted echo. Until it has learned (the first ~1.5 s of her speech) the mic must be strictDb above its
  // floor; if it finds no echo (AEC / headphones) it lets everything through. Needs speak({ pcm }) (or ref: () => dB of her output now). With an ATTEND
  // listener created with { bands: true } it also compares 8 spectral bands (the user's voice fills bands her echo leaves empty): far fewer misses.
  echoGate: { enabled: false, marginDb: 6, strictDb: 40, maxLagS: 0.4, decaysDbS: [60, 120, 240], minOpenS: 0.06, estEveryS: 0.25, minActiveS: 1.0,
              minCorr: 0.35, windowS: 8, jitterS: 0.04, extendS: 0.3, minClearS: 0.12, bands: true, bandMarginDb: 8 },
  thinkTimeoutS: 9,             // thinking without a reply falls back to listening
  idleAfterS: 8,                // no user voice this long after a reply / turn: idle
  gaze: {
    listen: { onS: [1.9, 3.6], awayS: [0.9, 1.6] },             // ~70 % on the user (Argyle)
    speak: { onS: [0.9, 1.7], awayS: [1.6, 3.0] },              // ~40 %
    idle: { onS: [1.5, 4], awayS: [1, 3] },
    turnStartAwayS: [1.0, 1.8],                                  // look away at the turn start, back 1-2 s in (Kendon)
    yieldLeadS: [0.6, 0.9],                                      // back on the user for the last 0.5-1 s, then hold
    thinkHoldS: [0.12, 0.25],                                    // a moment on the user after the turn end, then the thinking aversion
    thinkAwayS: [2.8, 4.2], thinkBackS: [0.5, 0.9]               // long waits: thinking aversions about 3.5 s with short glances back
  },
  blinkPerMin: { idle: 17, listening: 17, thinking: 20, speaking: 26, yielding: 17 },   // Bentivoglio; the viewer's blinker draws the intervals
  nod: { afterPauseS: 0.4, minTurnS: 2, delayS: [0.42, 0.5], refractoryS: 2.4, durS: 0.75 },   // backchannel nods: pause >= 0.4 s in a turn > 2 s
  maxNodDeg: 4, headAccel: 90,  // deg/s^2: the per-frame velocity change bound at 60 fps (1.5 deg/s per frame; motion spike: 1.5-1.95 after)
  prosody: { pitchDegPerZ: 0.9, pitchUpMax: 1.6, pitchDownMax: 1.0, nodDeg: [1.0, 2.6], browUp: 0.55, vowelGain: 0.1, vowelMin: 0.9, vowelMax: 1.1 },
  breath: { periodS: [3.8, 5], amp: 0.55, deep: 1, standInZoom: 0.0015, standInPitchDeg: 0.06 },
  smileShare: 0.3,              // smiling speech: this share of oo moves to ee per unit of smile (section 3.1.8)
  // trained expression controls (spikes/lf_train x*, models v23+; spikes/lf_expr): used when the model has them, else the synthetic / stand-in ones.
  // Weight 1 = the generated still's full expression (strong), so the cues stay well below it; caps hold every sum.
  expr: { brow: 0.6, browMax: 0.6, frown: 0.5, frownMax: 0.6, eyeSmile: 0.35, eyeSmileMax: 0.5, grin: 0.5, laugh: 0.6, openMax: 0.65, wide: 0.5, wideMax: 0.6,
          sadPerValence: 0.35, sadMax: 0.3, smileAh: 0.5, smileAhMax: 0.4, laughSmile: 0.3, joyValence: 0.6, joyOpen: 0.25, joyRefractoryS: 12,
          tinyOpenMax: 0.3, tinySmileAhMax: 0.2, tinyMaxGaussians: 12000 },   // (micro) the tiny tier's open smile is poor (INTEGRATION): capped there
  // MICRO (spikes/lf_micro): small, short, content-timed movements on top of the states. { enabled: false } = the behaviour before 2026-11-26 exactly
  // (same random stream, same output frame for frame); every part has its own switch. Uses its own random stream, so the conversation schedule
  // (gaze, nods, beats) stays the same with it on.
  micro: {
    enabled: true,
    blinkPerMin: { idle: 16, listening: 15, thinking: 24, speaking: 24, yielding: 18 }, attentiveBlink: 0.8,   // fewer while the user talks, more while thinking
    blinkIbiCV: null,             // (lf_iriscode, opt-in) e.g. 0.8: the viewer draws blink intervals log-normal with this CV (human-like); null = its uniform draw
    gazeBlink: { enabled: true, minDeg: 7, chance: [[7, 0.2], [12, 0.45], [20, 0.8], [30, 0.95]] },        // blink with a gaze shift (Evinger: likelier the larger)
    lid: { enabled: true, downPerDeg: 0.014, upPerDeg: 0.006, max: 0.12, min: -0.06, totalMax: 0.2, tauS: 0.07 },   // totalMax: the whole held lid (mood + settle + follow); above ~.25 the two lids droop unevenly (sheets/stills1)          // the upper lid follows the eyes' pitch
    drift: { enabled: true, deg: 0.22, hz: 0.35 },                                                          // slow fixational drift (the viewer does microsaccades)
    thinkSearch: { enabled: true, stepDeg: [1.2, 3.2], everyS: [0.45, 1.1] },                               // the eyes keep moving a little while thinking
    words: { enabled: true, refractoryS: 1.6, leadS: 0.06, pos: 0.2, neg: 0.14, question: 0.3 },           // fleeting eye smile / concern / brow on words
    hedgePress: { enabled: true, amount: 0.32, durS: 0.38, gapS: 0.18 },                                    // lips press before a hesitant answer
    afterglow: { enabled: true, eyeSmile: 0.14, smile: 0.07, durS: 3.5 },                                   // a smile lingers after a laugh / grin
    swallow: { enabled: true, everyS: [40, 110], pitchDeg: 0.7, press: 0.22 },
    lipPart: { enabled: true, everyS: [20, 60], holdS: [3, 8], amount: [0.05, 0.09] },                      // idle: lips part a little now and then
    shift: { enabled: true, everyS: [22, 55], yawDeg: 1.6, rollDeg: [-0.5, 1.5], pitchDeg: 0.6 }            // idle: posture settles somewhere new
  },
  // IDLE DIRECTOR (spikes/lf_micro): a varied idle repertoire (off by default; the demo page turns it on with b.setDirector(true))
  director: {
    enabled: false, medianS: 4.2, sigma: 0.5, minS: 1.6, maxS: 14, activityHz: 0.012,
    weights: { glance: 3, place: 3, read: 1.2, smile: 1.4, brow: 0.8, thinks: 1, shift: 1, swallow: 0.5, lips: 0.6, sigh: 0.5, nod: 0.5,
               checkin: 1.6, longblink: 0.6, signature: 0.25, wide: 0.3, quiet: 2.2 },
    cooldownS: { glance: 4, place: 8, read: 25, smile: 14, brow: 10, thinks: 15, shift: 20, swallow: 45, lips: 30, sigh: 40, nod: 18, checkin: 10,
                 longblink: 15, signature: 90, wide: 45, quiet: 0 }
  },
  // LIVELY (spikes/lf_smooth), off unless enabled (createBehaviour(v, { config: { lively: { enabled: true } } })): smoother hand-offs and more
  // human head motion. Own random stream (the conversation schedule, micro and director draws stay the same); { enabled: false } = before, frame for frame.
  lively: {
    enabled: true,                 // default on since 2026-11-29 (user); { enabled: false } = the old motion, frame for frame
    // tilt, lean-in, posture shift and the pitch-follows-F0 lag as critically damped followers (time constant = half the old lag, same ramp delay):
    // the old first-order lags start every change with a velocity step (a visible "kick" in roll at listening -> thinking, in pitch on each F0 jump)
    order2: { enabled: true },
    // speech-coupled head motion beyond the pitch beat (Hadar et al. 1983; Graf et al. 2002; Busso et al. 2007: neutral speech moves ALL three axes,
    // per-utterance SD 3.3 / 0.9 / 0.8 deg): a small turn and tilt ride on each accent beat; at a phrase end the head settles down and tilts a little
    speechHead: { enabled: true, yawDeg: [0.8, 1.6], rollDeg: [0.6, 1.2], phrasePitchDeg: 0.5, phraseRollDeg: 0.8, phraseS: 0.9 },
    // listener fast nods (Hale et al. 2019, J Nonverbal Behav 44: listeners show 2.6-6.5 Hz head-pitch "fast nods" ~22 % of the time, speakers ~10 %):
    // short bursts of small fast pitch oscillation while the user's voice is on. Added after the head follower (its 90 deg/s^2 bound would eat them)
    fastNods: { enabled: true, share: 0.2, hz: [2.6, 3.6], deg: [0.25, 0.45], cycles: [2, 4] },
    // fine 1/f-type head sway: two more octaves of the idle noise at the same spectral slope (amplitude ~ f^-1.2, Collins & De Luca 1993 postural sway),
    // so the head never sits frozen between actions (34 % of idle frames under 0.1 deg/s before)
    pink: { enabled: true, octaves: [[0.8, 0.09], [1.7, 0.04]], rollShare: 0.5 }
  }
};

// (lf_duplex) bargeIn option: true | false | { enabled, duck, duckMs | duckS, confirmMs | confirmS, ... } -> config fields (functions stay with the adapter)
function normBargeIn(v) {
  if (v === true) return { enabled: true }; if (!v || typeof v !== "object") return { enabled: false };
  const o = {}; for (const k of Object.keys(v)) if (typeof v[k] !== "function" && !(v[k] && typeof v[k] === "object")) o[k] = v[k];
  if (Number.isFinite(+v.confirmMs)) o.confirmS = +v.confirmMs / 1000; if (Number.isFinite(+v.duckMs)) o.duckS = +v.duckMs / 1000; if (Number.isFinite(+v.restoreMs)) o.restoreS = +v.restoreMs / 1000;
  delete o.confirmMs; delete o.duckMs; delete o.restoreMs; o.enabled = v.enabled !== false; return o;
}
// a gain ramp on a GainNode / AudioParam from the current value (linear, `s` seconds; 0 = now)
export function rampGain(target, g, s = 0.07) {
  const p = target && target.gain && typeof target.gain.setValueAtTime === "function" ? target.gain : target, ctx = (target && target.context) || null;
  if (!p || typeof p.setValueAtTime !== "function") return false;
  const now = ctx ? ctx.currentTime : 0, v = p.value;
  if (p.cancelScheduledValues) p.cancelScheduledValues(now); p.setValueAtTime(v, now);
  if (s > 0) p.linearRampToValueAtTime(g, now + s); else p.setValueAtTime(g, now);
  return true;
}

// ------------------------------------------------------------------ the engine: pure, stepped once per frame (tests drive it directly)
// o.controls: the model's control names; o.ranges: {name: [min, max]}; o.random; o.persona; o.clock: () => clip time of the playing reply (s)
export function createEngine(o = {}) {
  const cfg = mergeDeep(DEFAULT_BEHAVIOUR, o.config || {});
  if (o.bargeIn !== undefined && o.bargeIn !== null && o.bargeIn !== false) cfg.bargeIn = mergeDeep(cfg.bargeIn, normBargeIn(o.bargeIn));   // (lf_duplex) shorthand
  if (o.echoGate !== undefined && o.echoGate !== null && o.echoGate !== false) cfg.echoGate = mergeDeep(cfg.echoGate, o.echoGate === true ? { enabled: true } : { enabled: true, ...o.echoGate });   // (lf_iriscode)
  if (o.legacy) { cfg.micro = { ...cfg.micro, enabled: false }; cfg.lively = { ...cfg.lively, enabled: false }; }      // the behaviour before 2026-11-26 (spikes/lf_micro), frame for frame
  const persona = o.persona && o.persona.thinkDir ? { ...DEFAULT_PERSONA, ...o.persona } : makePersona((o.persona && o.persona.seed) || o.seed || 1, o.persona || {});
  const rand = o.random || seededRandom((persona.seed || 1) * 31 + 5), rr = (a, b) => a + (b - a) * rand(), rrA = a => rr(a[0], a[1]);
  const names = (o.controls || []).slice(), has = n => names.includes(n), ranges = o.ranges || {};
  const handlers = {}; const emit = (ev, arg) => { for (const fn of (handlers[ev] || []).slice()) { try { fn(arg); } catch (e) { console.error(e); } } };
  let T = 0;                                                       // engine time (s)
  const st = { name: "idle", since: 0, manual: false, auto: o.auto !== false };
  const user = { voice: false, level: 0, turnStart: -1, inTurn: false, lastVoiceT: -99, lastStop: -99, pausesInTurn: 0, levelAvg: 0, riseRun: 0, pos: { x: 0, y: 0 }, present: null, smiling: 0,
                 voicedS: 0, turnS: 0, rate: 0, onsets: 0, f0: [], lastSeen: -99 };
  const reply = { active: false, t0: 0, clock: null, ana: null, cues: [], cueI: 0, end: null, dur: null, yielded: false, holdUntil: -1, speechSeen: false, lastSpeak: -99, accI: 0, phI: 0, nsI: 0, pauseI: 0 };
  const mood = { valence: 0, arousal: 0.4, engagement: 0.6 }, moodT = { ...mood };
  const pulses = [];                                               // { ch, t0, dur, amp, shape(u, t), tag }
  const last = {};                                                  // refractory memory: gesture -> last start time
  const hist = { avSide: [] };
  const gaze = { onUser: true, x: 0, y: 0, until: 0, kind: "user", override: null, lockOn: false };
  let inStep = false, pendingBlink = false, yieldHold = false, headF0 = 0, blinkNow = false, wasSpeaking = false, notSpeakingFor = 0, speakingFor = 0, idleQuiet = 0, settle = 0, lipPart = 0, browHold = 0, tilt = 0, tiltTarget = 0, lean = 0, leanTarget = 0, settled = false;
  // (micro, MOTION request 3) exact exponential lags instead of first-order Euler (frame-rate independent); legacy keeps min(1, dt / tau)
  const lagK = (dt, tau) => ((cfg.micro || {}).enabled === true ? 1 - Math.exp(-dt / Math.max(1e-4, tau)) : Math.min(1, dt / tau));
  // (micro, MOTION request 2) head followers: a pre-lag + critically damped spring (bell-shaped speed, no bang-bang plateau), still bounded by headAccel
  const mkF = a => { const M_ = cfg.micro || {}; return M_.enabled === true && (M_.head || {}).smooth !== false ? makeSmoothFollower(a, (M_.head || {}).T ?? 0.06, (M_.head || {}).preS ?? 0.03) : makeFollower(a); };
  const fol = { yaw: mkF(cfg.headAccel), pitch: mkF(cfg.headAccel), roll: mkF(cfg.headAccel * 0.6) };
  const noise = { yaw: makeNoise(rand, [{ hz: 0.06, amp: 1.6 }, { hz: 0.15, amp: 0.7 }, { hz: 0.37, amp: 0.2 }]), pitch: makeNoise(rand, [{ hz: 0.07, amp: 0.6 }, { hz: 0.19, amp: 0.3 }, { hz: 0.43, amp: 0.1 }]),
                  roll: makeNoise(rand, [{ hz: 0.05, amp: 0.5 }, { hz: 0.13, amp: 0.25 }]) };
  const breath = { v: 0.3, o1: 0.3, out: 0.3, phase: rand(), period: rrA(cfg.breath.periodS), inhale: null, deep: 0 };
  let blinkRateState = null;
  const memo = { visits: 0, greeted: false };
  // ---- micro (spikes/lf_micro): its own random stream (the core schedule above is unchanged by it)
  const MC = cfg.micro || {}, MON = MC.enabled === true, mon = k => MON && MC[k] && MC[k].enabled !== false;
  const mrand = o.microRandom || seededRandom((persona.seed || 1) * 977 + 211), mr = (a, b) => a + (b - a) * mrand(), mrA = a => mr(a[0], a[1]);
  const mic = { lid: 0, thinkOff: { x: 0, y: 0 }, thinkNext: 0, drift: MON ? { x: makeNoise(mrand, [{ hz: (MC.drift || {}).hz || 0.35, amp: 1 }, { hz: 1.1 * ((MC.drift || {}).hz || 0.35), amp: 0.4 }]),
                y: makeNoise(mrand, [{ hz: (MC.drift || {}).hz || 0.35, amp: 1 }, { hz: 1.3 * ((MC.drift || {}).hz || 0.35), amp: 0.4 }]) } : null,
                lastTarget: { x: 0, y: 0 }, swallowAt: MON ? T + mrA((MC.swallow || {}).everyS || [40, 110]) : 1e9, lipAt: MON ? T + mrA((MC.lipPart || {}).everyS || [20, 60]) : 1e9,
                lipUntil: -1, lipAmt: 0, lip: 0, shiftAt: MON ? T + mrA((MC.shift || {}).everyS || [22, 55]) : 1e9, shiftT: { yaw: 0, pitch: 0, roll: 0 }, shift: { yaw: 0, pitch: 0, roll: 0 },
                lastWordCue: -99, spk: 0, og: 1 };
  // ---- lively (spikes/lf_smooth): own random stream, nothing below runs unless config.lively.enabled
  const LC = cfg.lively || {}, LON = LC.enabled === true, lon = k => LON && LC[k] && LC[k].enabled !== false;
  const lrand = o.livelyRandom || seededRandom((persona.seed || 1) * 6151 + 37), lr = (a, b) => a + (b - a) * lrand(), lrA = a => lr(a[0], a[1]);
  const cd2 = (s, u, dt, Tc) => { const w = 1 / Tc, d = s.x - u, c = s.v + w * d, e = Math.exp(-w * dt); s.x = u + (d + c * dt) * e; s.v = (s.v - w * c * dt) * e; return s.x; };   // critically damped, exact for any dt
  const lv = { tilt: { x: 0, v: 0 }, lean: { x: 0, v: 0 }, f0: { x: 0, v: 0 }, shift: { yaw: { x: 0, v: 0 }, pitch: { x: 0, v: 0 }, roll: { x: 0, v: 0 } },
               yawSide: lrand() < 0.5 ? -1 : 1, fn: null, fnNext: 0,
               pink: lon("pink") ? ["yaw", "pitch", "roll"].reduce((a, k) => { a[k] = makeNoise(lrand, (LC.pink.octaves || []).map(([hz, amp]) => ({ hz: hz * (k === "pitch" ? 1.13 : k === "roll" ? 0.91 : 1), amp: amp * (k === "roll" ? (LC.pink.rollShare ?? 0.5) : 1) }))); return a; }, {}) : null };
  const tier = o.tier || null;
  // barge-in (spikes/lf_duplex): o.audio = { setGain(g, rampS), pause() } from the adapter (either may be missing: then only the events tell the host)
  const AUD = o.audio || {}, BI = { phase: "off", t0: 0, voicedS: 0, quietS: 0, gain: 1, cooldownUntil: -1 };
  const biCfg = () => cfg.bargeIn || {}, biOn = () => biCfg().enabled === true;
  function setOutGain(g, s) { BI.rampFrom = outGainAt(T); BI.rampT0 = T; BI.rampS = s || 0; BI.gain = g; if (typeof AUD.setGain === "function") { try { AUD.setGain(g, s); } catch (e) { console.error(e); } } }
  function outGainAt(t) { if (!(BI.rampS > 0) || t >= BI.rampT0 + BI.rampS) return t < BI.rampT0 && BI.rampFrom !== undefined ? BI.rampFrom : BI.gain; const u = clamp((t - BI.rampT0) / BI.rampS, 0, 1); return BI.rampFrom + (BI.gain - BI.rampFrom) * u; }
  // ---- (lf_iriscode) echo gate: 10 ms cells of mic level and her output level (dB), lag / coupling / decay learned from them (see DEFAULT_BEHAVIOUR.echoGate)
  const EGH = 0.01, egC = () => cfg.echoGate || {}, egOn = () => egC().enabled === true;
  const EG = { n: 0, mic: null, ref: null, usr: null, cell: -1, micCell: -1, micNow: -120, off: null, floor: -70, floorExt: false, est: null, nextEst: 0, open: true, openRun: 0,
               excess: null, mode: "off", fired: false };
  const EGB = ECHO_BANDS.length - 1;
  function egInit() { const n = Math.round(Math.max(2, egC().windowS ?? 8) / EGH); EG.n = n; EG.mic = new Float32Array(n).fill(-120); EG.ref = new Float32Array(n).fill(-120); EG.usr = new Uint8Array(n); EG.cell = Math.floor(T / EGH); EG.micCell = EG.cell;
    EG.micB = new Float32Array(n * EGB).fill(-120); EG.refB = new Float32Array(n * EGB).fill(-120); EG.bandsNow = null; EG.hasBands = false; EG.tmpB = new Float32Array(EGB); }
  function egRefBands(tCell, k) {                                  // her output's band levels at engine time tCell -> refB cell k (only when the mic has bands)
    const o = k * EGB; if (!EG.hasBands || egC().bands === false) { EG.refB.fill(-120, o, o + EGB); return; }
    const A = reply.ana, pcm = reply.pcm, sr = reply.sr; if (!reply.active || !pcm || !sr || typeof egC().ref === "function") { EG.refB.fill(-120, o, o + EGB); return; }
    const tc = clipTime() - (T - tCell); if (tc < 0 || tc >= pcm.length / sr) { EG.refB.fill(-120, o, o + EGB); return; }
    const len = Math.round(0.032 * sr), gDb = 20 * Math.log10(Math.max(1e-4, outGainAt(tCell)));
    bandLevels(pcm, Math.round(tc * sr) - (len >> 1), len, sr, ECHO_BANDS, EG.tmpB); for (let b = 0; b < EGB; b++) EG.refB[o + b] = EG.tmpB[b] + gDb;
  }
  function egRefNow(tCell) {                                       // her output level (dB) at engine time tCell
    const C = egC(), gDb = 20 * Math.log10(Math.max(1e-4, outGainAt(tCell)));
    if (typeof C.ref === "function") { try { const v = +C.ref(tCell); return Number.isFinite(v) ? v + gDb : -120; } catch (e) { return -120; } }
    const A = reply.ana; if (!reply.active || !A || !A.db) return -120;
    const tc = clipTime() - (T - tCell); if (tc < 0 || tc >= A.duration) return -120;
    return A.db[clamp(Math.round(tc / A.hop - 0.5), 0, A.n - 1)] + gDb;
  }
  function egMic(db, tl, floorDb, bands) {                         // a mic level: dB, the listener's own time of it, its noise floor, its band levels (all but db optional)
    if (!egOn() || !Number.isFinite(db)) return;
    if (!EG.mic) egInit();
    const hb = bands && bands.length === EGB; if (hb && !EG.hasBands) EG.hasBands = true;
    let tE = T;
    if (Number.isFinite(tl)) { const o2 = T - tl; EG.off = EG.off === null || o2 < EG.off ? o2 : EG.off + 0.001 * 0.03; tE = tl + EG.off; }   // listener clock -> engine time (least-lag mapping)
    const c = Math.min(Math.floor(T / EGH), Math.floor(tE / EGH));
    for (let k = Math.max(EG.micCell + 1, c - EG.n + 1); k <= c; k++) { const i = ((k % EG.n) + EG.n) % EG.n; EG.mic[i] = db; if (hb) EG.micB.set(bands, i * EGB); }
    if (c > EG.micCell) EG.micCell = c; EG.micNow = db;
    if (Number.isFinite(floorDb)) { EG.floor = floorDb; EG.floorExt = true; }
  }
  function egTail(arr, end, k, len, tol = 0) {                     // the room-decayed envelope of her output at cell `end`: max_j ref[end-j] - k*j*hop,
    let m = -120; const N = EG.n, J = Math.min(len, Math.ceil(45 / (k * EGH)));   // held flat over +-tol cells (timing jitter of the mic frames)
    for (let j = -tol; j <= J + tol; j++) { const v = arr[(((end - j) % N) + N) % N] - k * Math.max(0, Math.abs(j) <= tol ? 0 : j - tol) * EGH; if (v > m) m = v; } return m;
  }
  function egTailB(end, k, b, tol) {                               // egTail on band b of refB
    let m = -120; const N = EG.n, J = Math.ceil(45 / (k * EGH));
    for (let j = -tol; j <= J + tol; j++) { const v = EG.refB[((((end - j) % N) + N) % N) * EGB + b] - k * Math.max(0, Math.abs(j) <= tol ? 0 : j - tol) * EGH; if (v > m) m = v; } return m;
  }
  function egEstimate() {                                          // lag search: which delay and decay make her output envelope look most like the mic
    const C = egC(), N = EG.n, end = EG.micCell, maxL = Math.round((C.maxLagS ?? 0.4) / EGH), L0 = end - N + 1;
    const r = new Float32Array(N), m = new Float32Array(N), u = new Uint8Array(N);
    for (let i = 0; i < N; i++) { const k = (((L0 + i) % N) + N) % N; r[i] = EG.ref[k]; m[i] = EG.mic[k]; u[i] = EG.usr[k]; }
    let rMax = -120, act = 0; for (let i = 0; i < N; i++) { if (r[i] > rMax) rMax = r[i]; } for (let i = 0; i < N; i++) if (r[i] > rMax - 30) act++;
    if (act * EGH < (C.minActiveS ?? 1.5) || rMax < -100) return;
    let best = null; const E = new Float32Array(N);
    for (const k of C.decaysDbS || [120]) {
      E[0] = r[0]; for (let i = 1; i < N; i++) E[i] = Math.max(r[i], E[i - 1] - k * EGH);
      for (let L = 0; L <= maxL; L++) {
        let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
        for (let i = L + maxL; i < N; i++) { if (u[i]) continue; const x = E[i - L]; if (x < rMax - 40) continue; const y = m[i]; n++; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y; }
        if (n < 50) continue; const vx = sxx - sx * sx / n, vy = syy - sy * sy / n, c = vx > 1e-9 && vy > 1e-9 ? (sxy - sx * sy / n) / Math.sqrt(vx * vy) : 0;
        if (!best || c > best.corr) best = { corr: c, L, k };
      }
    }
    if (!best) return;
    // the lag from the correlation; the room decay as the one that gives the tightest echo bound (smallest p95 - p50 of mic - prediction) at that lag
    let pick = null;
    for (const k of C.decaysDbS || [120]) {
      E[0] = r[0]; for (let i = 1; i < N; i++) E[i] = Math.max(r[i], E[i - 1] - k * EGH);
      const d = []; for (let i = best.L + maxL; i < N; i++) if (!u[i] && E[i - best.L] > rMax - 40) d.push(m[i] - E[i - best.L]);
      if (d.length < 30) continue; const sp = quant(d, 0.95) - quant(d, 0.5); if (!pick || sp < pick.sp) pick = { k, sp };
    }
    if (!pick) return; best.k = pick.k;
    E[0] = r[0]; for (let i = 1; i < N; i++) E[i] = Math.max(r[i], E[i - 1] - best.k * EGH);
    const d = [], fl = EG.floor; for (let i = best.L + maxL; i < N; i++) if (!u[i] && E[i - best.L] > rMax - 20) d.push(m[i] - E[i - best.L]);
    if (d.length < 30) return;
    const cpl = quant(d, 0.3), res = d.map(x => x - cpl), spread = Math.max(0, quant(res, 0.95) - quant(res, 0.5));
    const rise = cpl + rMax - 10 - fl;                             // how far her loud parts lift the mic above its floor (30th pct: robust to the user talking)
    let bandsEst = null;
    if (EG.hasBands && C.bands !== false) {                        // per band: coupling (30th pct) and spread of mic - her band envelope at the found lag / decay
      bandsEst = { c: new Float32Array(EGB), s: new Float32Array(EGB) }; const Eb = new Float32Array(N);
      for (let b = 0; b < EGB; b++) {
        for (let i = 0; i < N; i++) { const v = EG.refB[((((L0 + i) % N) + N) % N) * EGB + b]; Eb[i] = i ? Math.max(v, Eb[i - 1] - best.k * EGH) : v; }
        const db = []; for (let i = best.L + maxL; i < N; i++) if (!u[i] && E[i - best.L] > rMax - 20) db.push(EG.micB[((((L0 + i) % N) + N) % N) * EGB + b] - Eb[i - best.L]);
        if (db.length < 30) { bandsEst = null; break; }
        const cb = quant(db, 0.3); bandsEst.c[b] = cb; bandsEst.s[b] = Math.max(0, quant(db, 0.95) - quant(db, 0.5));
      }
    }
    EG.est = { corr: +best.corr.toFixed(3), lagS: best.L * EGH, decayDbS: best.k, couplingDb: cpl, spreadDb: spread, riseDb: rise, echo: best.corr >= (C.minCorr ?? 0.35) && rise > 4, unsure: best.corr < (C.minCorr ?? 0.35) && rise > 4, t: T, bands: bandsEst };   // unsure: the mic rises with her but no lag fits: stay strict
  }
  function egStep(dt) {                                            // per frame while enabled: write her output cells, re-estimate, decide open / closed
    if (!EG.mic) egInit();
    const C = egC(), c1 = Math.floor(T / EGH);
    for (let c = Math.max(EG.cell + 1, c1 - EG.n + 1); c <= c1; c++) { const k = ((c % EG.n) + EG.n) % EG.n; EG.ref[k] = egRefNow(c * EGH); egRefBands(c * EGH, k); EG.usr[k] = 0; }
    EG.cell = c1;
    if (EG.micCell >= 0) { const k = ((EG.micCell % EG.n) + EG.n) % EG.n; if (user.voice && EG.open && EG.mode !== "free") EG.usr[k] = 1; }   // keep the user's own voice out of the learning
    if (!EG.floorExt && EG.micCell >= 0) EG.floor = EG.micNow < EG.floor ? EG.micNow : Math.min(EG.floor + 1.5 * dt, EG.micNow);
    if (T >= EG.nextEst) { EG.nextEst = T + (C.estEveryS ?? 0.25); egEstimate(); }
    egDecide();
    EG.openRun = user.voice && EG.open ? EG.openRun + dt : 0;
    if (!user.voice) EG.fired = false;
    // a voice that began inside her echo and has now come clear of it: the barge-in onset
    if (biOn() && st.name === "speaking" && user.voice && !EG.fired && BI.phase === "off" && T >= BI.cooldownUntil && EG.openRun >= (C.minOpenS ?? 0.06) - 1e-9) { EG.fired = true; emit("bargein", { t: T, echo: EG.mode, late: true }); bargeInStart(); }
  }
  function egDecide() {                                            // open / closed for the newest mic level (also called at a speechstart, between frames)
    const C = egC();
    for (let c = EG.cell + 1, c1 = Math.floor(T / EGH); c <= c1; c++) { const k = ((c % EG.n) + EG.n) % EG.n; EG.ref[k] = egRefNow(c * EGH); egRefBands(c * EGH, k); EG.usr[k] = 0; EG.cell = c; }
    // her output in the last maxLag + room tail, up to now: is there anything she could be hearing of herself?
    const maxL = Math.round((C.maxLagS ?? 0.4) / EGH), cm = EG.micCell, mic = EG.micNow;
    const herRecent = egTail(EG.ref, EG.cell, 60, EG.cell - cm + maxL + 40) > -100;
    if (!herRecent) { EG.mode = "quiet"; EG.open = true; EG.excess = null; }
    else if (!EG.est || EG.est.unsure) { EG.mode = "strict"; EG.excess = mic - (EG.floor + (C.strictDb ?? 24)); EG.open = EG.excess > 0; }
    else if (!EG.est.echo) { EG.mode = "free"; EG.open = true; EG.excess = null; }
    else { const tol = Math.round((C.jitterS ?? 0.04) / EGH), P = EG.est.couplingDb + egTail(EG.ref, cm - Math.round(EG.est.lagS / EGH), EG.est.decayDbS, 200, Math.min(tol, Math.round(EG.est.lagS / EGH))), margin = Math.max(C.marginDb ?? 6, EG.est.spreadDb + 2);
      EG.mode = "echo"; EG.pred = P; EG.excess = mic - P - margin;
      const BE = EG.est.bands;
      if (BE && EG.hasBands) {                                     // spectral: the user fills bands her echo leaves empty; the 2nd-best band must clear its margin
        const L = Math.round(EG.est.lagS / EGH), tl = Math.min(tol, L), cmK = ((cm % EG.n) + EG.n) % EG.n; let x1 = -99, x2 = -99;
        for (let b = 0; b < EGB; b++) { const x = EG.micB[cmK * EGB + b] - (BE.c[b] + egTailB(cm - L, EG.est.decayDbS, b, tl)) - Math.max(C.bandMarginDb ?? 8, BE.s[b] + 2); if (x > x1) { x2 = x1; x1 = x; } else if (x > x2) x2 = x; }
        EG.mode = "echo-bands"; EG.excessB = x2; EG.excess = Math.max(EG.excess, x2);
      }
      EG.open = EG.excess > 0 && mic > EG.floor + 6; }
  }
  const userVoiceNow = () => user.voice && (!egOn() || EG.open);
  // the director (off unless setDirector): see DEFAULT_BEHAVIOUR.director
  const DIR = { on: !!(cfg.director && cfg.director.enabled), cfg: cfg.director || {}, next: 0, pauseUntil: -1, last: {}, prev: null, log: [], act: null,
                places: null, rand: null };

  function on(ev, fn) { (handlers[ev] || (handlers[ev] = [])).push(fn); return () => { const a = handlers[ev], i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); }; }
  function rollRoom(side) { const L = o.limits ? o.limits() : null; if (!L || !L.roll) return 6; return Math.max(0, (side > 0 ? L.roll[1] : -L.roll[0]) / DEG); }   // degrees the viewer allows that way
  function refractory(name, s) { if (T - (last[name] ?? -99) < s) return false; last[name] = T; return true; }
  function pulse(ch, dur, amp, shape, t0 = T, tag) { pulses.push({ ch, t0, dur, amp, shape, tag }); }
  function ctl(name) { return "ctl:" + name; }

  // ---- state
  function setState(name, opts = {}) {
    if (!STATES.includes(name)) throw new Error("unknown state " + name);
    if (opts.manual) st.manual = true;
    if (st.name === name) return;
    const prev = st.name; st.name = name; st.since = T;
    enter(name, prev);
    emit("state", { state: name, prev, t: T });
  }
  function enter(name, prev) {
    if (name === "thinking") {
      // a moment on the user, then the thinking aversion (persona direction), an inbreath, lips part slightly
      gaze.override = null; setGaze(true, rrA(cfg.gaze.thinkHoldS), "user");
      inhale(0.7, 1);
      if (rand() < 0.5 && refractory("blinkThink", 2)) blinkLater(gaze.until - T);   // people blink on large gaze shifts
    } else if (name === "speaking") {
      reply.speechSeen = true; gaze.lockOn = false;
      // back 1-2 s in; a short reply comes back later in that range so that the turn-end hold is not most of it
      const R = reply.active && reply.end !== null ? reply.end - reply.yieldLead - clipTime() : 9, away = R > 3.5 ? rrA(cfg.gaze.turnStartAwayS) : clamp(R - 0.9, 1.0, 2.0);
      if (gaze.onUser || gaze.kind !== "think") setGaze(false, away, "turnstart", speakAway(true));
      else gaze.until = T + away;                                     // already looking away (thinking): keep it, come back 1-2 s in
      leanTarget = 0; tiltTarget = 0;
    } else if (name === "yielding") {
      setGaze(true, 1.5, "yield"); gaze.lockOn = true;
      if (has("browUp")) pulse(ctl("browUp"), 1.1, 0.25 * persona.expressiveness, u => envelope(u * 1.1, 1.1, 0.25, 0.6));
      if (mood.valence >= -0.2) pulse(ctl("smile"), 1.6, 0.08, u => envelope(u * 1.6, 1.6, 0.3, 0.9));
    } else if (name === "listening") {
      gaze.lockOn = false; if (!gaze.onUser) setGaze(true, rrA(cfg.gaze.listen.onS), "user");
    } else if (name === "idle") { gaze.lockOn = false; idleQuiet = 0; }
    applyBlinkRate();
  }
  // the viewer's own blinker keeps its interval after a triggered blink, so the blinks this module triggers (pauses, phrase ends, cues) come out of the
  // state's budget: the viewer is given the rest (at least 6 / min)
  const evBlinks = [];
  function applyBlinkRate() {
    while (evBlinks.length && T - evBlinks[0] > 20) evBlinks.shift();
    const evRate = Math.round(evBlinks.length * 60 / Math.max(10, Math.min(20, T)) / 2) * 2;   // whole steps: the viewer's preset is re-set only on a change
    let base = cfg.blinkPerMin[st.name] || 17;
    if (MON && MC.blinkPerMin) { base = MC.blinkPerMin[st.name] || base; if (st.name === "listening" && user.voice) base *= MC.attentiveBlink ?? 1; }   // attentive listening: fewer
    const per = Math.max(6, base - evRate), k = persona.blinkScale * (0.85 + 0.35 * mood.arousal), mean = 60 / (per * k);
    const iv = [+(mean * 0.65).toFixed(2), +(mean * 1.35).toFixed(2)];
    if (!blinkRateState || blinkRateState[0] !== iv[0] || blinkRateState[1] !== iv[1]) { blinkRateState = iv; emit("blinkrate", { state: st.name, intervalS: iv, perMin: +(60 / mean).toFixed(1) }); }
  }
  // ---- gaze
  function speakAway(first) {
    // side aversion (alternating more often than not: refractory memory), a little up or down
    const lastSide = hist.avSide[hist.avSide.length - 1] || 0, side = lastSide && rand() < 0.65 ? -lastSide : (rand() < 0.5 ? -1 : 1);
    hist.avSide.push(side); if (hist.avSide.length > 6) hist.avSide.shift();
    const a = persona.aversionDeg * rr(0.75, 1.2) * (first ? 1.1 : 1);
    return { x: side * a, y: rr(-0.35, 0.25) * a, head: -side * rr(1.5, 2.8) };   // the head turns a little the same way as the eyes
  }
  function thinkAway() {
    const d = persona.thinkDir, sx = /left/.test(d) ? -1 : 1, up = /up/.test(d) ? 1 : 0.2, a = persona.aversionDeg * rr(1.1, 1.4);
    return { x: sx * a, y: up * a * rr(0.6, 0.85), head: -sx * rr(2, 3.2), headPitch: up * rr(0.8, 1.4) };
  }
  // a hesitant user (slow, quiet speech): softer, smaller aversions
  function listenAway() { const hes = user.turnS > 2 && user.voicedS / Math.max(0.1, user.turnS) < 0.45, side = rand() < 0.5 ? -1 : 1, a = persona.aversionDeg * rr(0.4, 0.65) * (hes ? 0.6 : 1); return { x: side * a, y: -rr(0.3, 0.6) * a, head: -side * rr(0.5, 1.2) }; }
  function setGaze(onUser, dur, kind, away) {
    const from = gaze.onUser ? (user.pos || { x: 0, y: 0 }) : { x: gaze.x + mic.thinkOff.x, y: gaze.y + mic.thinkOff.y };
    gaze.onUser = onUser; gaze.kind = kind; gaze.until = T + dur; gaze.t0 = T;
    if (!onUser) { gaze.x = away.x; gaze.y = away.y; gaze.head = away.head || 0; gaze.headPitch = away.headPitch || 0; } else { gaze.head = 0; gaze.headPitch = 0; }
    if (mon("gazeBlink")) {                                          // (micro) a blink with the gaze shift, likelier the larger it is
      const to = onUser ? (user.pos || { x: 0, y: 0 }) : { x: gaze.x, y: gaze.y }, amp = Math.hypot(to.x - from.x, to.y - from.y), G = MC.gazeBlink, C = G.chance;
      if (amp >= G.minDeg) {
        let p = C[C.length - 1][1]; for (let i = 0; i < C.length - 1; i++) if (amp < C[i + 1][0]) { p = C[i][1] + (C[i + 1][1] - C[i][1]) * (amp - C[i][0]) / (C[i + 1][0] - C[i][0]); break; }
        if (mrand() < p) { doBlink(true); emit("micro", { name: "gazeblink", t: T, amp }); }
      }
    }
    mic.thinkOff = { x: 0, y: 0 }; mic.thinkNext = T + (MON ? mrA((MC.thinkSearch || {}).everyS || [0.45, 1.1]) : 0);
    emit("gaze", { onUser, kind, t: T, until: gaze.until });
  }
  function planGaze() {
    const s = st.name, G = cfg.gaze;
    if (gaze.override && T >= gaze.override.until) gaze.override = null;
    if (s === "speaking" && reply.active && !reply.yielded && reply.end !== null) {
      const tc = clipTime(), rem = reply.end - tc;
      if (rem <= reply.yieldLead && T >= reply.holdUntil) { reply.yielded = true; gaze.override = null; setGaze(true, rem + 2, "yield"); gaze.lockOn = true; emit("turnyield", { t: T, clipTime: tc, remaining: rem }); return; }
    }
    if (gaze.lockOn) return;
    if (T < gaze.until) return;
    if (s === "thinking") {
      const thinkS = T - st.since;
      if (gaze.onUser) setGaze(false, rrA(G.thinkAwayS), "think", thinkAway());
      else if (thinkS > 3) setGaze(true, rrA(G.thinkBackS), "user");          // long wait: a short glance back
      else gaze.until = T + 0.5;
      return;
    }
    if (s === "speaking") {
      let on = !gaze.onUser, dur = on ? rrA(G.speak.onS) : rrA(G.speak.awayS);
      if (reply.active && reply.end !== null && !reply.yielded) {     // plan backwards from the turn-end hold: the last aversion ends at it
        const room = reply.end - reply.yieldLead - clipTime();
        if (on) { if (room - dur < 0.9) dur = room >= 1.5 ? Math.max(0.6, room - rr(0.9, 1.4)) : room + 0.5; }
        else if (room < 0.6) { on = true; dur = room + 0.5; }
        else dur = Math.min(dur, room);
      }
      if (on) setGaze(true, dur, "user"); else setGaze(false, dur, "speak", speakAway(false));
      return;
    }
    if (s === "listening" || s === "yielding") {
      const on = !gaze.onUser;
      if (on || user.voice === false && T - user.lastStop < 0.6) setGaze(true, rrA(G.listen.onS), "user");     // keep the eyes on the user at their pauses
      else setGaze(false, rrA(G.listen.awayS), "listen", listenAway());
      return;
    }
    // idle / presence: the user (if any) half the time; after a long quiet the attention drifts (settle)
    const on = !gaze.onUser && !settled;
    if (on) setGaze(true, rrA(G.idle.onS), "user");
    else { const a = listenAway(); if (settled) { a.y = -persona.aversionDeg * rr(0.7, 1); a.x *= 0.6; } if (settled && MON) { a.x = mr(-1, 1) * persona.aversionDeg * 0.9; a.y = -persona.aversionDeg * mr(0.3, 1); a.head = -a.x * 0.12; }   /* (micro) a long quiet looks around, not between two spots */ setGaze(false, settled ? rr(4, 8) : rrA(G.idle.awayS), settled ? "settle" : "idle", a); }
  }
  // ---- breath: rest cycle 12-16 / min; inhales before replies and at her pauses; exhale across a phrase
  function inhale(dur, depth, at = T) { breath.inhale = { t0: at, dur, depth }; }
  function stepBreath(dt) {
    const sp = st.name === "speaking";
    if (breath.inhale && T >= breath.inhale.t0) {
      const b = breath.inhale, u = (T - b.t0) / b.dur;
      if (T >= b.t0 + b.dur + 0.3) breath.inhale = null; else breath.v = Math.max(breath.v, b.depth * ss(u));   // a short hold at the top
    }
    if (breath.inhale && T >= breath.inhale.t0) { /* inhaling */ }
    else if (sp) breath.v = Math.max(0, breath.v - dt * 0.12);           // a slow exhale across the phrase
    else {
      breath.phase += dt / breath.period; if (breath.phase >= 1) { breath.phase -= 1; breath.period = rrA(cfg.breath.periodS); }
      const p = breath.phase, target = p < 0.4 ? ss(p / 0.4) : 1 - ss((p - 0.4) / 0.6);   // inhale 40 %, exhale 60 %
      breath.v += (target * cfg.breath.amp - breath.v) * Math.min(1, dt * 3);
    }
    const k = lagK(dt, 0.09); breath.o1 += (breath.v - breath.o1) * k; breath.out += (breath.o1 - breath.out) * k;   // two lags: no step in what the chest does
  }
  // ---- gestures
  function nod(depth, opts = {}) {
    depth = Math.min(depth, cfg.maxNodDeg, 3); const dur = opts.dur || cfg.nod.durS, dbl = opts.double ?? persona.nodStyle === "double";
    if (dbl) { pulse("pitch", dur * 0.75, -depth * 0.75, bump); pulse("pitch", dur * 0.7, -depth * 0.45, bump, T + dur * 0.62); }
    else pulse("pitch", dur, -depth, u => bump(u) - 0.12 * bump(clamp(u * 3 - 2, 0, 1)));   // down, a hint of rebound
    emit("cue", { name: "nod", t: T, depth });
  }
  function blinkLater(dt) { pulses.push({ ch: "blinkNow", t0: T + Math.max(0, dt), dur: 0.02, amp: 1, shape: () => 1 }); }
  const BLINK_RANK = { false: 0, half: 1, true: 2, long: 3 };
  function doBlink(kind = true) { if (kind === false) return; if (evBlinks.length && T - evBlinks[evBlinks.length - 1] < (kind === "long" ? 0.6 : 1.2)) return;   // not two of ours within 1.2 s (0.6 before a long one)
    evBlinks.push(T); const cur = inStep ? blinkNow : pendingBlink; const k = BLINK_RANK[String(kind)] > BLINK_RANK[String(cur)] ? kind : cur; if (inStep) blinkNow = k; else pendingBlink = k; }
  function longBlink() { doBlink("long"); emit("cue", { name: "longblink", t: T }); }   // the viewer's long blink (~0.6 s: close 0.13, shut 0.27, open 0.2)

  function smile(amount, dur, rise = 0.3) { pulse(ctl("smile"), dur, amount, u => envelope(u * dur, dur, rise, Math.min(persona.smileFadeS, dur * 0.6))); }
  function brow(amount, dur = 0.8) {
    if (has("xBrowUp")) pulse(ctl("xBrowUp"), dur, amount * cfg.expr.brow * persona.expressiveness, u => envelope(u * dur, dur, 0.18, 0.45));   // trained brow raise (forehead lines)
    else if (has("browUp")) pulse(ctl("browUp"), dur, amount * persona.expressiveness, u => envelope(u * dur, dur, 0.18, 0.45)); else pulse("pitch", dur, 0.6 * amount, bump);
  }
  const env = (dur, rise, fall) => u => envelope(u * dur, dur, rise, fall);
  // an open, toothy smile (grin / laugh / joy): xSmileOpen with smile (its still has smile 1); faded out while she talks (stepped below)
  function openSmile(amount, dur, rise = 0.2) { smile(Math.min(1, amount * 1.2), dur, rise); pulse(ctl("xSmileOpen"), dur, amount, env(dur, rise, Math.min(0.6, dur * 0.4))); }
  function cue(name, opts = {}) {
    const k = (opts.strength ?? 1) * persona.expressiveness, at = opts.at ?? T, untilT = opts.until;
    if (at > T + 1e-6) { pulses.push({ ch: "cue", t0: at, dur: 0.02, amp: 0, shape: () => 0, cue: { name, opts: { ...opts, at: undefined } } }); return; }
    const dur = opts.dur || (untilT ? Math.max(0.6, untilT - T) : null);
    switch (name) {
      case "smile": smile(0.35 * k, dur || 2.2); if (has("xEyeSmile")) pulse(ctl("xEyeSmile"), dur || 2.2, cfg.expr.eyeSmile * k, env(dur || 2.2, 0.35, Math.min(persona.smileFadeS, (dur || 2.2) * 0.6))); break;   // a Duchenne smile: the eyes smile too
      case "grin":
        if (has("xSmileOpen")) { openSmile(cfg.expr.grin * k, dur || 1.4); if (has("xEyeSmile")) pulse(ctl("xEyeSmile"), dur || 1.4, 0.5 * cfg.expr.eyeSmile * k, env(dur || 1.4, 0.2, 0.5)); break; }
        smile(0.75 * k, dur || 1.4, 0.2); if (has("blink")) pulse(ctl("blink"), dur || 1.4, 0.12, u => bump(u)); break;   // a grin narrows the eyes a touch
      case "laugh":
        if (has("xSmileOpen")) { openSmile(cfg.expr.laugh * k, dur || 1.8, 0.15); if (has("xEyeSmile")) pulse(ctl("xEyeSmile"), dur || 1.8, cfg.expr.eyeSmile * k, env(dur || 1.8, 0.15, 0.6)); }
        else { smile(0.8 * k, dur || 1.8, 0.15); if (has("blink")) pulse(ctl("blink"), dur || 1.8, 0.15, u => bump(u)); }
        break;
      // composites (micro). Each falls back to what the model has.
      case "warm": { const d = dur || 2.4; smile(0.3 * k, d, 0.4); if (has("xEyeSmile")) pulse(ctl("xEyeSmile"), d, 0.3 * k, env(d, 0.4, Math.min(1.2, d * 0.5)));
        if (has("xBrowUp")) pulse(ctl("xBrowUp"), d, 0.08 * k, env(d, 0.5, 0.8)); else if (has("browUp")) pulse(ctl("browUp"), d, 0.1 * k, env(d, 0.5, 0.8));
        pulse("pitch", Math.min(d, 1.6), -0.6 * k, bump); break; }
      case "curious": { const d = dur || 1.6; brow(0.45 * k, d); if (has("xEyesWide")) pulse(ctl("xEyesWide"), d, 0.12 * k, env(d, 0.2, 0.5));
        const side = persona.tiltSide === "left" ? 1 : -1, room = Math.min(2.2, 0.8 * rollRoom(side)); if (room > 0.5) pulse("roll", d + 0.4, side * room * k, bump); break; }
      case "concern": { const d = dur || 2; if (has("xSad")) pulse(ctl("xSad"), d, 0.22 * k, env(d, 0.3, 0.7)); if (has("xFrown")) pulse(ctl("xFrown"), d, 0.15 * k, env(d, 0.3, 0.7)); else if (has("furrow")) pulse(ctl("furrow"), d, 0.3 * k, env(d, 0.3, 0.7));
        pulse("pitch", Math.min(d, 1.4), -0.5 * k, bump); break; }
      case "surprise": { const d = dur || 1.1; if (has("xEyesWide")) pulse(ctl("xEyesWide"), d, 0.45 * k, env(d, 0.1, 0.5)); else if (has("blink")) pulse(ctl("blink"), d, -0.2 * k, env(d, 0.1, 0.5));
        brow(0.65 * k, d); pulse("mouth:mid", d, 0.14 * k, env(d, 0.1, 0.5)); pulse("pitch", d, 0.8 * k, bump); break; }   // mid: gone while she speaks (the lip guard)
      case "sad": { const d = dur || 2.6; if (has("xSad")) pulse(ctl("xSad"), d, 0.3 * k, env(d, 0.4, 1)); pulse("pitch", Math.min(d, 2), -0.8 * k, bump); break; }
      case "hmm": { const d = dur || 1.4; gaze.override = { until: T + d }; setGaze(false, d, "think", thinkAway()); pulse("mouth:press", 0.5, 0.3 * k, bump);
        if (has("xFrown")) pulse(ctl("xFrown"), d, 0.12 * k, env(d, 0.25, 0.5)); break; }
      case "brow": brow(0.7 * k, dur || 0.8); break;
      case "frown": if (has("xFrown")) pulse(ctl("xFrown"), dur || 1.5, cfg.expr.frown * k, env(dur || 1.5, 0.25, 0.5)); else if (has("furrow")) pulse(ctl("furrow"), dur || 1.5, 0.6 * k, env(dur || 1.5, 0.25, 0.5)); break;
      case "thinks": gaze.override = { until: T + (dur || 1.3) }; setGaze(false, dur || 1.3, "think", thinkAway()); break;
      case "glance": gaze.override = { until: T + 0.55 }; setGaze(false, 0.55, "glance", { x: (rand() < 0.5 ? -1 : 1) * persona.aversionDeg * 1.3, y: rr(-2, 2) }); break;
      case "nod": nod(persona.nodDeg * k, { double: false }); break;
      case "shake": {
        if (!o.canShake || !o.canShake()) { nod(1.2 * k); break; }     // far side must be clean at the current yaw; else a small nod
        const dd = dur || 1.1; pulse("yaw", dd, (MON ? 4.8 : 3) * k, u =>   /* micro: the smooth follower passes less of a 2 Hz shake; 4.8 gives about the legacy amplitude (3.4 vs 3.1 deg p-p) */ Math.sin(2 * Math.PI * 2 * u) * bump(u)); break;
      }
      case "wide":
        if (has("xEyesWide")) { pulse(ctl("xEyesWide"), dur || 1, cfg.expr.wide * k, env(dur || 1, 0.15, 0.4)); brow(0.3 * k, dur || 1); break; }
        if (has("blink")) pulse(ctl("blink"), dur || 1, -0.22 * k, u => envelope(u * (dur || 1), dur || 1, 0.15, 0.4)); brow(0.5 * k, dur || 1); break;
      case "wink": {
        const w = names.find(n => /^(wink|blink)(L|R|Left|Right)$/.test(n));
        if (w && o.canWink && o.canWink()) pulse(ctl(w), 0.4, 1, u => bump(u));
        else signature(); break;                                       // no per-eye lid control: her slow blink + half smile instead
      }
      default: return;
    }
    if ((name === "laugh" || name === "grin") && mon("afterglow")) {   // (micro) the smile lingers in the eyes after the laugh, fading over seconds
      const A = MC.afterglow, d0 = (dur || (name === "laugh" ? 1.8 : 1.4)) * 0.7, d = A.durS;
      if (has("xEyeSmile")) pulse(ctl("xEyeSmile"), d, A.eyeSmile * k, env(d, 0.5, d * 0.7), T + d0);
      pulse(ctl("smile"), d, A.smile * k, env(d, 0.5, d * 0.7), T + d0);
    }
    emit("cue", { name, t: T, opts });
  }
  function signature() { longBlink(0.55); smile(0.22, 1.8); }

  // ---- user side
  function userEvent(e) {
    const tt = e.at ?? T;
    if (e.type === "level") { user.level = e.level; if (Number.isFinite(e.db)) egMic(e.db, e.tl, e.floorDb, e.bands); return; }
    if (e.type === "speechstart") {
      user.voice = true; user.lastVoiceT = tt; user.lastSeen = T; if (!user.inTurn) { user.inTurn = true; user.turnStart = e.t0 ?? tt; user.pausesInTurn = 0; user.onsets = 0; }
      user.onsets++; pendingNod = null; settled = false;
      // laughter-like bursts (3.6.3): three or more short voice onsets within 1.5 s -> she smiles with it
      user.bursts = (user.bursts || []).filter(x => T - x < 1.5); user.bursts.push(T);
      if (user.bursts.length >= 3 && st.name !== "speaking" && refractory("laughSmile", 6)) {
        if (has("xSmileOpen")) openSmile(cfg.expr.laughSmile * persona.expressiveness, 2.6, 0.35); else smile(0.4 * persona.expressiveness, 2.6, 0.35);
        emit("cue", { name: "laughsmile", t: T });
      }
      if (st.auto && (st.name === "idle" || st.name === "yielding" || st.name === "thinking")) setState("listening");
      if (st.name === "idle" && idleQuiet > 15) notice();
      if (st.name === "speaking") {
        if (egOn()) { if (!EG.mic) egInit(); egDecide(); EG.openRun = 0; EG.fired = false; if (EG.open) { EG.fired = true; emit("bargein", { t: T, echo: EG.mode }); if (biOn()) bargeInStart(); else if (cfg.autoYield) yieldTurn(); }
                      else emit("bargeingated", { t: T, mode: EG.mode, excessDb: EG.excess }); }   // (lf_iriscode) inside her echo: wait for it to come clear (egStep)
        else { emit("bargein", { t: T }); if (biOn()) bargeInStart(); else if (cfg.autoYield) yieldTurn(); }
      }
      return;
    }
    if (e.type === "speechend") { user.voice = false; user.lastStop = e.t0 ?? tt; return; }
    if (e.type === "pause") {
      user.voice = false; user.lastStop = e.t0 ?? user.lastStop; user.pausesInTurn++;
      if (st.name !== "listening") return;
      if (rand() < 0.5 && refractory("blinkPause", 1.5)) doBlink(true);      // listeners blink at the speaker's pauses
      const turnLen = user.lastStop - user.turnStart, pauseLen = T - user.lastStop, N = cfg.nod;
      // backchannel: only after a pause >= 0.4 s inside a turn > 2 s; decided at 0.4 s, played 0.42-0.62 s after the pause began
      if (turnLen >= N.minTurnS) pendingNod = { stop: user.lastStop, at: user.lastStop + Math.max(N.afterPauseS + 0.02, rrA(N.delayS)), decideAt: user.lastStop + N.afterPauseS, pauseLen };
      return;
    }
    if (e.type === "turnend") {
      user.inTurn = false; user.voice = false; user.lastStop = e.t0 ?? user.lastStop;
      const turnLen = e.turnLen ?? (user.lastStop - user.turnStart);
      userTurnEnded(turnLen, e);
    }
  }
  let pendingNod = null;
  function userTurnEnded(turnLen, e) {
    // context reactions (3.6.3): a question (rising pitch at the end) -> brow; laughter (energy bursts) -> smile; long turn -> "got it"
    if (e && e.question) brow(0.6, 0.9);
    if (st.name === "listening" && turnLen > 2.5 && !pendingNod && T - (last.nod ?? -99) > 1.5 && rand() < 0.45 && refractory("gotit", 6)) { last.nod = T; longBlink(0.6); nod(persona.nodDeg * 0.8, { double: false }); }
    leanTarget = 0; tiltTarget = 0;
    if (st.auto && cfg.autoThink && st.name === "listening") setState("thinking");
  }
  function stepUser(dt) {
    // pending backchannel nod: cancelled when the user goes on before it, never during speech
    if (pendingNod) {
      if (user.voice || user.level > 0.2 || st.name !== "listening") pendingNod = null;   // the user goes on: no nod (level reacts before the voice detector)
      else if (T >= pendingNod.at) {
        const p = pendingNod; pendingNod = null;
        const hes = user.turnS > 2 && user.voicedS / Math.max(0.1, user.turnS) < 0.45;   // hesitant user: fewer nods
        const chance = persona.backchannel * (hes ? 0.5 : 1);
        const gap = cfg.nod.refractoryS * (user.rate > 0 ? clamp(4 / user.rate, 0.7, 1.4) : 1);   // mirrors the user's pace
        if (rand() < chance && refractory("nod", gap)) { nod(persona.nodDeg); if (rand() < 0.2) longBlink(0.5); }
      }
    }
    // listening: tilt after 1.2 s of the user talking, lean in after 2 s, small smile when the user's voice rises in energy
    if (st.name === "listening" && user.inTurn) {
      const tl = T - user.turnStart; user.turnS = tl; if (user.voice) user.voicedS += dt;
      if (tl > 1.2) {                                                // toward the persona's side if the model has room there (v21b: roll -1..+4), else the other
        let side = persona.tiltSide === "left" ? 1 : -1; const want = persona.tiltDeg * (0.8 + 0.4 * mood.engagement);
        if (rollRoom(side) < 2.5 && rollRoom(-side) > rollRoom(side)) side = -side;
        tiltTarget = side * Math.min(want, 0.85 * rollRoom(side));
      }
      if (tl > 2) leanTarget = persona.leanIn * (0.6 + 0.6 * mood.engagement);
      user.levelAvg += (user.level - user.levelAvg) * lagK(dt, 2.5);
      if (user.voice && user.level > user.levelAvg + 0.18) user.riseRun += dt; else user.riseRun = 0;
      if (user.riseRun > 0.3 && refractory("listenSmile", 7)) { smile(0.16, 2.2, 0.4); user.riseRun = 0; }
      if (tl > 2) user.rate = user.onsets / tl;                     // voice onsets per second: a rough pace
    } else if (!user.inTurn) { user.voicedS = 0; user.turnS = 0; }
    if (st.name !== "listening") { if (st.name !== "yielding") tiltTarget = 0; leanTarget = 0; }
  }
  function notice() {                                               // the "noticing" beat after a long quiet: head turns to the user, brow, gaze, smile
    settled = false; idleQuiet = 0; gaze.override = null; setGaze(true, rr(2, 3.5), "user");
    pulse("yaw", 0.9, (rand() < 0.5 ? -1 : 1) * 1.6, bump); brow(0.5, 0.9); smile(0.12 + (memo.visits > 1 ? 0.1 : 0), 2);
    emit("cue", { name: "notice", t: T });
  }

  // ---- reply (her clip)
  // (lf_iriscode) clip.analysis may be a Promise (from analyseClipAsync), and clip.async / config.analysisAsync = true starts one here: the clip's
  // prosody plan then arrives a few frames later instead of blocking this call (attachAnalysis). Default: analysed right here, as before.
  function speak(clip = {}) {
    const given = clip.analysis, isP = given && typeof given.then === "function";
    const wantAsync = !given && clip.pcm && clip.sampleRate && (clip.async ?? cfg.analysisAsync) === true;
    const pend = isP ? given : wantAsync ? analyseClipAsync(clip.pcm, clip.sampleRate, { timings: clip.timings, nonSpeech: clip.nonSpeech }) : null;
    const ana = pend ? null : given || (clip.pcm && clip.sampleRate ? analyseClip(clip.pcm, clip.sampleRate, { timings: clip.timings, nonSpeech: clip.nonSpeech }) : null);
    if (pend) { const tok = reply.tok = (reply.tok || 0) + 1; pend.then(A => { if (reply.tok === tok && reply.active && A) attachAnalysis(A, clip); }, e => console.error(e)); }
    reply.active = true; reply.t0 = T; reply.clock = clip.clock || null; reply.ana = ana; reply.yielded = false; reply.speechSeen = false;
    reply.cues = (clip.cues || []).slice().sort((a, b) => a.t - b.t); reply.cueI = 0; reply.accI = 0; reply.phI = 0; reply.nsI = 0; reply.pauseI = 0;
    reply.dur = clip.duration ?? (ana ? ana.duration : null);
    const lastLetter = Array.isArray(clip.timings) ? [...clip.timings].reverse().find(c => /[\p{L}\p{N}]/u.test(c.char || "")) : null;
    reply.end = lastLetter ? lastLetter.end : ana ? ana.speechEnd : reply.dur;
    reply.start = Array.isArray(clip.timings) && clip.timings.length ? (clip.timings.find(c => /[\p{L}\p{N}]/u.test(c.char || "")) || {}).start ?? 0 : ana ? ana.speechStart : 0;
    reply.yieldLead = rrA(cfg.gaze.yieldLeadS); reply.holdUntil = -1;
    reply.pcm = clip.pcm || null; reply.sr = clip.sampleRate || 0;   // (lf_iriscode) the echo gate's band reference
    reply.words = Array.isArray(clip.timings) && clip.timings.length ? clip.timings : Array.isArray(clip.words) && clip.words.length ? clip.words : null;   // (lf_duplex) for the heard text
    if (BI.phase === "duck") { BI.phase = "off"; } if (BI.gain < 1) setOutGain(1, 0);   // a new clip starts at full gain
    if (ana && ana.speechStart > 0.35) inhale(Math.min(0.6, ana.speechStart), cfg.breath.deep);   // an inhale before the first word
    reply.mw = []; reply.mwI = 0;
    if (MON && Array.isArray(clip.timings) && (mon("words") || mon("hedgePress"))) {   // (micro) word-timed flickers; LLM tags near a word win
      const W = microWordCues(clip.timings, MC.wordLists || MICRO_WORDS), tagT = reply.cues.map(c => c.t);
      if (mon("words")) reply.mw = W.ev.filter(e => !tagT.some(t => Math.abs(t - e.t) < 0.7));
      if (mon("hedgePress") && W.hedge !== null) {
        const H = MC.hedgePress, t0 = T + (W.hedge - clipTime()) - H.gapS - H.durS;
        if (t0 >= T && T - (last.hedgePreview ?? -99) > 3) { pulse("mouth:press", H.durS, H.amount, bump, t0); emit("micro", { name: "hedgepress", t: t0 }); }
      }
    }
    return pend || ana;
  }
  function attachAnalysis(A, clip) {                                 // a late analysis: plan from now on, skip what the clip has already passed
    const tc = clipTime(), hasT = Array.isArray(clip.timings) && clip.timings.length;
    reply.ana = A; if (reply.dur == null) reply.dur = A.duration;
    if (!hasT) { reply.end = A.speechEnd; reply.start = A.speechStart; }
    while (reply.accI < A.accents.length && A.accents[reply.accI].t < tc - 0.1) reply.accI++;
    while (reply.phI < A.phraseEnds.length && A.phraseEnds[reply.phI] < tc - 0.05) reply.phI++;
    while (reply.pauseI < A.pauses.length && A.pauses[reply.pauseI].t0 < tc - 0.05) reply.pauseI++;
    while (reply.nsI < A.nonSpeech.length && A.nonSpeech[reply.nsI].start < tc - 0.05) reply.nsI++;
    if (A.speechStart > 0.35 && tc < A.speechStart - 0.2) inhale(Math.min(0.6, A.speechStart - tc), cfg.breath.deep);
    emit("analysis", { t: T, lateS: tc });
  }
  function clipTime() { if (reply.clock) { const c = reply.clock(); if (Number.isFinite(c)) return c; } return T - reply.t0; }
  function stepReply(dt, f) {
    if (!reply.active) return;
    const tc = clipTime(), A = reply.ana, P = cfg.prosody;
    // clip-anchored cues (LLM tags): fire 0.12 s ahead of their word
    while (reply.cueI < reply.cues.length && reply.cues[reply.cueI].t - 0.12 <= tc) {
      const c = reply.cues[reply.cueI++], k = c.strength ?? 1;
      const thru = c.name === "smile" ? Math.max(0.8, (c.phraseEnd ?? c.t + 1.5) - tc + 0.3) : undefined;
      cue(c.name, { strength: k, dur: thru });
    }
    // (micro) word-timed micro-expressions: 150-500 ms, low amplitude, at most one per refractoryS
    while (reply.mw && reply.mwI < reply.mw.length && reply.mw[reply.mwI].t - (MC.words.leadS ?? 0.06) <= tc) {
      const e = reply.mw[reply.mwI++], Wc = MC.words; if (e.t < tc - 0.15 || T - mic.lastWordCue < Wc.refractoryS) continue;
      const k = persona.expressiveness;
      if (e.kind === "pos") { const d = mr(0.38, 0.5); if (has("xEyeSmile")) pulse(ctl("xEyeSmile"), d, Wc.pos * k, env(d, 0.12, 0.26)); pulse(ctl("smile"), d + 0.15, 0.4 * Wc.pos * k, env(d + 0.15, 0.12, 0.3)); }
      else if (e.kind === "neg") { const d = mr(0.42, 0.55); if (has("xSad")) pulse(ctl("xSad"), d, Wc.neg * k, env(d, 0.12, 0.3)); else if (has("furrow")) pulse(ctl("furrow"), d, 2 * Wc.neg * k, env(d, 0.12, 0.3)); }
      else if (e.kind === "question") { if (T - (last.browBeat ?? -99) < 1) continue; last.browBeat = T; const d = mr(0.32, 0.45);
        if (has("xBrowUp")) pulse(ctl("xBrowUp"), d, Wc.question * k, env(d, 0.1, 0.22)); else if (has("browUp")) pulse(ctl("browUp"), d, 1.2 * Wc.question * k, env(d, 0.1, 0.22)); }
      mic.lastWordCue = T; emit("micro", { name: "word:" + e.kind, t: T, word: e.word });
    }
    if (!A) return;
    // accents: a nod scaled by pitch and energy (cap 4 deg incl. the rest of the head motion), a brow on the bigger pitch peaks
    while (reply.accI < A.accents.length && A.accents[reply.accI].t - 0.3 <= tc) {
      const a = A.accents[reply.accI++]; if (a.t < tc - 0.1) continue;
      const depth = clamp(P.nodDeg[0] + (P.nodDeg[1] - P.nodDeg[0]) * clamp(0.5 * (a.f0z + a.ez) / 2, 0, 1), P.nodDeg[0], P.nodDeg[1]) * persona.expressiveness;
      // a beat: the head rides up with the pitch rise into the accent, then drops past rest after it (peak down ~0.2 s after the vowel)
      if (refractory("beat", 0.9)) {
        pulse("pitch", 0.9, Math.min(depth, cfg.maxNodDeg - 0.5), u => 0.35 * bump(clamp(u / 0.45, 0, 1)) - bump(clamp((u - 0.25) / 0.75, 0, 1)), T, "beat");
        if (lon("speechHead")) {                                       // (lively) a turn + tilt ride on the beat, mostly alternating sides, scaled like the nod
          const S = LC.speechHead, k = Math.sqrt(depth / Math.max(0.1, P.nodDeg[1])) * persona.expressiveness;
          lv.yawSide = lrand() < 0.7 ? -lv.yawSide : lv.yawSide;
          pulse("yaw", 1.1, lv.yawSide * lrA(S.yawDeg) * k, bump);
          const big = rollRoom(1) >= rollRoom(-1) ? 1 : -1, rs = lrand() < 0.6 ? big : -big, room = 0.6 * rollRoom(rs);   // mostly toward the side the model has room on
          if (room > 0.2) pulse("roll", 1.2, rs * Math.min(room, lrA(S.rollDeg) * k), bump);
        }
      }
      if (a.big && refractory("browBeat", 1.8)) brow(P.browUp, 0.75);
    }
    // blinks at phrase boundaries (not inside a stressed word): at the phrase end, 60 %
    while (reply.phI < A.phraseEnds.length && A.phraseEnds[reply.phI] <= tc) { reply.phI++; if (rand() < 0.45 && refractory("blinkPhrase", 2.2)) doBlink(true);
      if (lon("speechHead") && T - (last.phraseSettle ?? -99) > 1.2) {   // (lively) the head settles at a phrase end: down a little, a slight tilt
        const S = LC.speechHead, d = S.phraseS, big = rollRoom(1) >= rollRoom(-1) ? 1 : -1, rs = lrand() < 0.7 ? big : -big, room = 0.6 * rollRoom(rs); last.phraseSettle = T;
        pulse("pitch", d, -S.phrasePitchDeg * persona.expressiveness, bump); if (room > 0.2) pulse("roll", d + 0.3, rs * Math.min(room, S.phraseRollDeg * persona.expressiveness), bump);
      } }
    // her own pauses >= 0.4 s: a quick inhale
    while (reply.pauseI < A.pauses.length && A.pauses[reply.pauseI].t0 <= tc) { const p = A.pauses[reply.pauseI++]; if (p.t1 - p.t0 >= 0.4) inhale(Math.min(0.45, p.t1 - p.t0 - 0.05), 0.85); }
    // non-speech in the clip: a breath -> the breath control; a sigh -> a long exhale + gaze down
    while (reply.nsI < A.nonSpeech.length && A.nonSpeech[reply.nsI].start <= tc) {
      const x = A.nonSpeech[reply.nsI++];
      if (x.kind === "breath") inhale(Math.max(0.25, x.end - x.start), 0.9);
      else { breath.v = Math.max(breath.v, 0.9); pulse("breathOut", x.end - x.start + 0.6, 1, u => u); gaze.override = { until: T + (x.end - x.start) + 0.5 }; setGaze(false, x.end - x.start + 0.5, "sigh", { x: rr(-3, 3), y: -persona.aversionDeg * 0.9, head: 0, headPitch: -0.6 }); emit("cue", { name: "sigh", t: T }); }
    }
  }
  function endReply() { reply.active = false; reply.clock = null; }
  // how far the reply got: words heard up to the cut (see heardSoFar); after the clip ended, all of it
  function heard(lagS = 0) {
    const src = reply.words; if (!src) return { spokenText: null, cutWord: null, heardText: null, remainingText: null, wordsSpoken: 0, wordsTotal: 0, complete: !reply.active, atS: reply.active ? clipTime() - lagS : null };
    const tc = reply.active ? clipTime() - lagS : Infinity, h = heardSoFar(src, tc);
    return h ? { ...h, atS: reply.active ? tc : null } : { spokenText: null, cutWord: null, heardText: null, remainingText: null, wordsSpoken: 0, wordsTotal: 0, complete: !reply.active, atS: reply.active ? tc : null };
  }
  function yieldTurn(opts = {}) {                                   // barge-in: brows up a touch, eyes on the user, give up the floor
    const h = { ...heard(+opts.lagS || 0), t: T, reason: opts.reason || "manual" };
    brow(0.45, 0.9); gaze.override = null; setGaze(true, 2.5, "user"); gaze.lockOn = false; reply.yielded = true;
    endReply(); yieldHold = true; setState("listening"); emit("yield", { t: T }); emit("yielded", h);
    return h;
  }
  function bargeInStart() {                                         // the user's onset while she speaks: duck now, decide confirmS later
    const C = biCfg();
    if (BI.phase === "duck") return;
    if (T < BI.cooldownUntil) { emit("bargeinignored", { t: T, reason: "cooldown" }); return; }
    BI.phase = "duck"; BI.t0 = T; BI.voicedS = 0; BI.quietS = 0; BI.maskedS = 0; BI.hadReply = reply.active;
    setOutGain(C.duck ?? 0.25, C.duckS ?? 0.07); emit("bargeinduck", { t: T, gain: C.duck ?? 0.25 });
  }
  function bargeInReject(reason) {
    const C = biCfg(); BI.phase = "off"; BI.cooldownUntil = T + (C.cooldownS ?? 0.8);
    setOutGain(1, C.restoreS ?? 0.25); emit("bargeinreject", { t: T, reason, voicedS: BI.voicedS, afterS: T - BI.t0 });
  }
  function stepBargeIn(dt, speakingNow) {
    if (BI.phase !== "duck") { if (BI.gain < 1 && !speakingNow && notSpeakingFor > 0.15) setOutGain(1, 0); return; }   // after a confirmed yield: back to 1 once she is silent
    const C = biCfg();
    const uv = userVoiceNow();                                       // (lf_iriscode) = user.voice unless the echo gate is on
    // (lf_iriscode) echo gate: a voice the listener hears that the gate can't tell from her echo is "masked": neither voice nor silence. The window
    // then waits (up to extendS) for the ducked echo to die down (lag + room) and decides on the clear frames only.
    const masked = egOn() && user.voice && !uv;
    if (uv) { BI.voicedS += dt; BI.quietS = 0; } else if (masked) BI.maskedS = (BI.maskedS || 0) + dt; else BI.quietS += dt;
    if (st.name !== "speaking" || (BI.hadReply && !reply.active)) return bargeInReject("replyended");   // her reply ended on its own inside the window: nothing to cut
    if (BI.quietS >= (C.rejectSilenceS ?? 0.15) - 1e-9) return bargeInReject("short");
    const win = C.confirmS ?? 0.3, el = T - BI.t0;
    if (masked && el < win + (egC().extendS ?? 0.3) - 1e-9) return;
    if (el >= win - 1e-9) {
      const need = egOn() ? Math.max(egC().minClearS ?? 0.12, (C.minVoicedShare ?? 0.6) * Math.min(win, el - (BI.maskedS || 0))) : (C.minVoicedShare ?? 0.6) * win;
      if (!uv || BI.voicedS < need - 1e-9) return bargeInReject("unvoiced");
      BI.phase = "off"; BI.cooldownUntil = T + (C.cooldownS ?? 0.8);
      const voicedS = BI.voicedS;
      if (C.pause !== false && typeof AUD.pause === "function") { try { AUD.pause(); } catch (e) { console.error(e); } }
      const h = yieldTurn({ reason: "bargein", lagS: C.lagS || 0 });
      emit("bargeinconfirm", { t: T, afterS: T - BI.t0, voicedS, heard: h });
    }
  }
  function holdFloor(s = 2) {                                       // "I am not done": gaze away, a slight inhale, no turn yield until it passes
    reply.holdUntil = T + s; gaze.override = { until: T + Math.min(s, 2.5) }; setGaze(false, Math.min(s, 2.5), "hold", speakAway(false)); inhale(0.45, 0.7); gaze.lockOn = false; reply.yielded = false;
    emit("holdfloor", { t: T, until: T + s });
  }

  // ---- micro (spikes/lf_micro): idle / quiet-listening events and the thinking search. Own random stream (mrand).
  function stepMicro(dt) {
    const s = st.name, quietUser = !user.voice && T - user.lastStop > 1.5, calm = (s === "idle" || (s === "listening" && quietUser)) && !reply.active;
    if (mon("swallow") && T >= mic.swallowAt) {                     // a swallow: a small chin dip with the lips pressed, sometimes a blink after
      const S = MC.swallow;
      if (calm && !gaze.override && !pendingNod) { pulse("pitch", 0.8, -S.pitchDeg, bump); pulse("mouth:press", 0.55, S.press, bump, T + 0.1); if (mrand() < 0.35) blinkLater(0.7); mic.swallowAt = T + mrA(S.everyS); emit("micro", { name: "swallow", t: T }); }
      else mic.swallowAt = T + mr(3, 8);
    }
    if (mon("lipPart")) {                                            // idle only: the lips part a little for a few seconds
      const L = MC.lipPart;
      if (mic.lipUntil > T && s !== "idle") mic.lipUntil = T;
      if (T >= mic.lipAt) { if (s === "idle") { mic.lipUntil = T + mrA(L.holdS); mic.lipAmt = mrA(L.amount); mic.lipAt = mic.lipUntil + mrA(L.everyS); emit("micro", { name: "lippart", t: T }); } else mic.lipAt = T + mr(4, 10); }
      const want = T < mic.lipUntil ? mic.lipAmt : 0; mic.lip += (want - mic.lip) * lagK(dt, (want > mic.lip ? 0.6 : 0.25));
    }
    if (mon("shift")) {                                              // idle: the posture settles somewhere new with a breath; back to centre in the other states
      const S = MC.shift;
      if (T >= mic.shiftAt) {
        if (s === "idle" && !gaze.override) { mic.shiftT = { yaw: mr(-1, 1) * S.yawDeg, pitch: mr(-1, 1) * S.pitchDeg, roll: mrA(S.rollDeg) }; inhale(0.9, 0.75); mic.shiftAt = T + mrA(S.everyS); emit("micro", { name: "shift", t: T }); }
        else mic.shiftAt = T + mr(4, 10);
      }
      if (s !== "idle") mic.shiftT = { yaw: 0, pitch: 0, roll: 0 };
      if (lon("order2")) { const Tc = (s === "idle" ? 1.4 : 2.0) / 2; for (const a of ["yaw", "pitch", "roll"]) mic.shift[a] = cd2(lv.shift[a], mic.shiftT[a], dt, Tc); }   // (lively) no velocity step
      else { const k = lagK(dt, (s === "idle" ? 1.4 : 2.0)); for (const a of ["yaw", "pitch", "roll"]) mic.shift[a] += (mic.shiftT[a] - mic.shift[a]) * k; }
    }
    if (mon("thinkSearch") && !gaze.onUser && (gaze.kind === "think" || gaze.kind === "read") && T >= mic.thinkNext) {   // small saccades around the aversion
      const S = MC.thinkSearch, a = mr(0, 2 * Math.PI), r = mrA(S.stepDeg), rd = gaze.kind === "read";
      mic.thinkOff = { x: clamp(mic.thinkOff.x * 0.3 + r * Math.cos(a) * (rd ? 1.6 : 1), -4.5, 4.5), y: clamp(mic.thinkOff.y * 0.3 + r * Math.sin(a) * (rd ? 0.25 : 0.6), -2.5, 2.5) };
      mic.thinkNext = T + mrA(S.everyS);
    }
  }
  // ---- idle director (spikes/lf_micro): a varied idle repertoire. Weighted choice with cooldowns and a no-repeat penalty, lognormal gaps scaled by a
  // slowly wandering activity level (busier and calmer minutes), a few persona-stable "places" in the room she returns to, action length added to the gap.
  function dirPlaces() {
    if (DIR.places) return DIR.places; const r = seededRandom((persona.seed || 1) * 313 + 7);
    DIR.places = [{ x: -15 + 4 * r(), y: -4 + 3 * r() }, { x: 12 + 5 * r(), y: 3 + 4 * r() }, { x: -6 + 3 * r(), y: 8 + 2 * r() }, { x: 4 - 8 * r(), y: -9 + 2 * r() }, { x: 16 + 3 * r(), y: -6 + 3 * r() }];
    return DIR.places;
  }
  function dirOk(k) {
    if (k === "smile") return has("smile") || has("xEyeSmile"); if (k === "wide") return has("xEyesWide") || has("blink"); if (k === "lips") return has("mid") && MON;
    if (k === "swallow" || k === "shift") return MON; if (k === "longblink" || k === "signature") return has("blink"); return true;
  }
  function dirRun(k, R) {
    const r2 = (a, b) => a + (b - a) * R(), sgn = () => (R() < 0.5 ? -1 : 1);
    switch (k) {
      case "glance": { const d = r2(0.6, 1.6), x = sgn() * r2(6, 16), y = r2(-6, 5); gaze.override = { until: T + d }; setGaze(false, d, "glance", { x, y, head: -x * 0.15, headPitch: y * 0.06 }); return d; }
      case "place": { const P = dirPlaces(); let i = Math.floor(R() * P.length); if (i === DIR.lastPlace) i = (i + 1 + Math.floor(R() * (P.length - 1))) % P.length; DIR.lastPlace = i;
        const d = r2(1.2, 3), p = P[i]; gaze.override = { until: T + d }; setGaze(false, d, "place", { x: p.x + r2(-1, 1), y: p.y + r2(-1, 1), head: -p.x * 0.2, headPitch: p.y * 0.1 }); return d; }
      case "read": { const d = r2(2.5, 5); gaze.override = { until: T + d }; setGaze(false, d, "read", { x: r2(-4, 4), y: -r2(7.5, 10), head: 0, headPitch: -r2(0.6, 1.2) }); return d; }
      case "smile": { const d = r2(1.6, 2.6); smile(r2(0.1, 0.18), d, 0.45); if (has("xEyeSmile")) pulse(ctl("xEyeSmile"), d, r2(0.1, 0.18), env(d, 0.45, 0.9)); return d; }
      case "brow": brow(r2(0.25, 0.4), r2(0.55, 0.8)); return 0.8;
      case "thinks": { const d = r2(1.2, 2.2); cue("thinks", { dur: d }); if (R() < 0.4 && has("xFrown")) pulse(ctl("xFrown"), d, 0.1, env(d, 0.3, 0.5)); return d; }
      case "shift": mic.shiftAt = T; return 1.5;
      case "swallow": mic.swallowAt = T; return 0.9;
      case "lips": mic.lipAt = T; return 1;
      case "sigh": { inhale(0.9, 1); pulse("breathOut", 2.2, 1, u => u, T + 1.1); const d = 2.6; gaze.override = { until: T + d }; setGaze(false, d, "sigh", { x: r2(-3, 3), y: -r2(5, 8), head: 0, headPitch: -0.5 }); return d; }
      case "nod": nod(r2(1, 1.6), { double: false, dur: 0.7 }); return 0.8;
      case "checkin": { const d = r2(1.5, 2.8); gaze.override = { until: T + d }; setGaze(true, d, "user"); brow(0.22, 0.7); smile(0.1, 1.8, 0.4); return d; }
      case "longblink": longBlink(); return 0.7;
      case "signature": signature(); return 1.8;
      case "wide": cue("wide", { strength: 0.35, dur: 0.9 }); return 0.9;
      default: return 0;                                             // quiet
    }
  }
  function stepDirector() {
    const C = DIR.cfg;
    if (!DIR.rand) { DIR.rand = o.directorRandom || seededRandom((persona.seed || 1) * 4241 + 99); DIR.actN = makeNoise(DIR.rand, [{ hz: C.activityHz || 0.012, amp: 1 }, { hz: 3 * (C.activityHz || 0.012), amp: 0.4 }]); DIR.next = T + 1.5; }
    if (st.name !== "idle" || T < DIR.pauseUntil) { DIR.next = Math.max(DIR.next, T + 1.5); return; }
    if (T < DIR.next) return;
    const R = DIR.rand, act = clamp(1 + 0.55 * DIR.actN(T), 0.45, 1.6), W = C.weights || {}, cd = C.cooldownS || {};
    const cand = []; let tot = 0;
    for (const k of Object.keys(W)) {
      if (!dirOk(k) || (k === DIR.prev && k === DIR.prev2)) continue; const age = T - (DIR.last[k] ?? -1e9); if (age < (cd[k] ?? 0)) continue;
      let w = W[k] * (k === DIR.prev ? 0.15 : 1) * (1 - Math.exp(-age / Math.max(6, 2 * (cd[k] || 3))));
      if (k === "quiet") w *= clamp(2 - act, 0.4, 1.6);
      if (w > 0) { cand.push([k, w]); tot += w; }
    }
    let k = "quiet", x = R() * tot; for (const [n, w] of cand) { x -= w; if (x <= 0) { k = n; break; } }
    const d = dirRun(k, R) || 0; DIR.last[k] = T; DIR.prev2 = DIR.prev; DIR.prev = k; DIR.log.push({ t: +T.toFixed(3), name: k, act: +act.toFixed(2) }); if (DIR.log.length > 1000) DIR.log.shift();
    emit("director", { name: k, t: T });
    const gz = Math.sqrt(-2 * Math.log(1 - R())) * Math.cos(2 * Math.PI * R());
    DIR.next = T + d + clamp(C.medianS * Math.exp(C.sigma * gz) / act, C.minS, C.maxS);
  }

  // ---- the frame
  const ctlOut = {};
  function step(f = {}) {
    const dt = clamp(f.dt ?? 1 / 60, 0, 0.25); T += dt; blinkNow = pendingBlink; pendingBlink = false; inStep = true;
    for (const k of Object.keys(ctlOut)) delete ctlOut[k];
    // mood eases toward its target (seconds)
    for (const k of ["valence", "arousal", "engagement"]) mood[k] += (moodT[k] - mood[k]) * lagK(dt, 1.5);
    // speaking from the viewer (clip playing + driver), with a hangover across her own pauses
    const vs = !!f.speaking;
    if (vs) { speakingFor += dt; notSpeakingFor = 0; reply.lastSpeak = T; } else { notSpeakingFor += dt; speakingFor = 0; }
    wasSpeaking = vs;
    if (yieldHold && notSpeakingFor > 0.3) yieldHold = false;      // after a yield the clip may run on for a moment until the host stops it
    if (egOn()) egStep(dt);                                          // (lf_iriscode) echo gate, off by default
    if (BI.phase !== "off" || BI.gain < 1) stepBargeIn(dt, vs);     // (lf_duplex) duck-then-yield; nothing runs here while barge-in is idle
    if (st.auto && vs && !yieldHold && st.name !== "speaking" && (speakingFor > 0.05 || reply.active)) setState("speaking");
    if (st.auto && st.name === "speaking" && T >= reply.holdUntil) {   // holdFloor: the floor is kept (gaze away) until it passes, even if the clip ended
      const tc = reply.active ? clipTime() : 0;
      const over = reply.active && reply.end !== null ? tc >= reply.end + 0.1 && notSpeakingFor > 0.05 : notSpeakingFor > 0.7;
      if (over || (!reply.active && notSpeakingFor > 0.7) || (reply.active && notSpeakingFor > 1.5 && (reply.dur === null || tc > reply.dur - 0.05))) {
        if (!reply.yielded) emit("turnyield", { t: T, late: true });
        endReply(); setState("yielding");
      }
    }
    if (st.auto && st.name === "yielding" && T - st.since > 1.6) setState(user.inTurn ? "listening" : "listening");
    if (st.auto && st.name === "thinking" && T - st.since > cfg.thinkTimeoutS) setState("listening");
    if (st.auto && st.name === "listening" && !user.inTurn && T - Math.max(user.lastStop, st.since) > cfg.idleAfterS) setState("idle");
    if (st.name === "idle") { idleQuiet += dt; if (idleQuiet > (o.settleAfterS ?? 30)) settled = true; } else { idleQuiet = 0; settled = false; }
    stepUser(dt); stepReply(dt, f); if (DIR.on) stepDirector(); if (MON) stepMicro(dt); planGaze(); stepBreath(dt); applyBlinkRate();

    // ---- head: band-limited noise (scaled by arousal), gaze-led head turn, tilt, prosody pitch, pulses; then the acceleration bound
    const ar = 0.6 + 0.8 * mood.arousal, sp = st.name === "speaking";
    let yaw = noise.yaw(T) * ar * (sp ? 1.2 : 1), pitch = noise.pitch(T) * ar, roll = noise.roll(T) * ar, zoom = 0;
    if (!gaze.onUser) { yaw += gaze.head || 0; pitch += gaze.headPitch || 0; }
    else if (user.pos) yaw -= clamp(user.pos.x * 0.3, -6, 6);        // part of the way toward where the user actually is (camera attention)
    if (settled) pitch -= 1.2;
    const o2 = lon("order2");                                          // (lively) critically damped: same ramp delay, no velocity step at a target change
    if (o2) tilt = cd2(lv.tilt, tiltTarget, dt, 0.45); else tilt += (tiltTarget - tilt) * lagK(dt, 0.9); roll += tilt;
    if (o2) lean = cd2(lv.lean, leanTarget, dt, 0.3); else lean += (leanTarget - lean) * lagK(dt, 0.6); zoom -= lean;   // closer
    const fz = sp && reply.active && reply.ana ? reply.ana.f0zAt(clipTime()) : 0; if (o2) headF0 = cd2(lv.f0, fz, dt, 0.075); else headF0 += (fz - headF0) * lagK(dt, 0.15);
    if (lv.pink) { const k = ar * (sp ? 1.2 : 1); yaw += lv.pink.yaw(T) * k; pitch += lv.pink.pitch(T) * k; roll += lv.pink.roll(T) * k; }   // (lively) fine 1/f-type sway
    { const P = cfg.prosody; pitch += clamp(headF0 * P.pitchDegPerZ * persona.expressiveness, -P.pitchDownMax, P.pitchUpMax); }   // the head follows the pitch (Munhall)
    if (MON) { yaw += mic.shift.yaw; pitch += mic.shift.pitch; roll += mic.shift.roll; }   // (micro) idle posture shifts
    const mouthOut = {};
        for (let i = pulses.length - 1; i >= 0; i--) {
      const p = pulses[i], u = (T - p.t0) / p.dur;
      if (u < 0) continue;
      if (p.ch === "blinkNow") { doBlink(true); pulses.splice(i, 1); continue; }
      if (p.ch === "cue") { pulses.splice(i, 1); cue(p.cue.name, p.cue.opts); continue; }
      if (u >= 1) { pulses.splice(i, 1); continue; }
      const v = p.amp * p.shape(u, T - p.t0);
      if (p.ch === "pitch") pitch += v; else if (p.ch === "yaw") yaw += v; else if (p.ch === "roll") roll += v; else if (p.ch === "zoom") zoom += v;
      else if (p.ch === "breathOut") breath.v = Math.max(0, breath.v - 0.02 * v);
      else if (p.ch.startsWith("ctl:")) { const n = p.ch.slice(4); ctlOut[n] = (ctlOut[n] || 0) + v; }
      else if (p.ch.startsWith("mouth:")) { const n = p.ch.slice(6); mouthOut[n] = (mouthOut[n] || 0) + v; }   // lip gestures: only while no speech (below)
    }
    // chin down: throat flecks below -3. Stay inside the viewer's limits short of its soft knee (it eases from 75 % of the room), so its knee adds no jerk
    { const L = o.limits ? o.limits() : null, dn = L && L.pitch ? -L.pitch[0] / DEG : 3.5, up = L && L.pitch ? L.pitch[1] / DEG : 4; pitch = clamp(pitch, -Math.min(cfg.maxNodDeg - 0.5, 0.82 * dn), 0.72 * up); }
    yaw = fol.yaw.step(yaw, dt); pitch = fol.pitch.step(pitch, dt); roll = fol.roll.step(clamp(roll, -6, 6), dt);
    if (lon("fastNods")) {                                             // (lively) listener fast nods: bursts of 2-4 small cycles while the user's voice is on
      const F = LC.fastNods, on = st.name === "listening" && user.voice && !pendingNod;
      if (lv.fn) { const u = (T - lv.fn.t0) / lv.fn.dur; if (u >= 1) lv.fn = null; else pitch += lv.fn.amp * Math.sin(2 * Math.PI * lv.fn.cyc * u) * bump(u); }   // zero value and slope at both ends
      else if (on && T >= lv.fnNext) {
        const hz = lrA(F.hz), cyc = Math.round(lrA(F.cycles)), dur = cyc / hz;
        lv.fn = { t0: T, dur, cyc, amp: -lrA(F.deg) };                 // starts chin-down (a nod); bursts cover ~share of the time her user talks
        lv.fnNext = T + dur + dur * (1 / Math.max(0.05, F.share) - 1) * lr(0.4, 1.6);
        if (lv.fn) emit("micro", { name: "fastnod", t: T, hz, cyc });
      }
      if (lv.fn) { const L = o.limits ? o.limits() : null, dn = L && L.pitch ? -L.pitch[0] / DEG : 3.5; pitch = Math.max(pitch, -Math.min(cfg.maxNodDeg - 0.5, 0.82 * dn)); }
    }

    // ---- face: mood baseline, breath, lips during the wait, energy-scaled vowels, smiling speech
    const dw = f.driverWeights || {};
    const smileBase = persona.smileBase + clamp(0.22 * mood.valence, -0.05, 0.22);
    if (has("smile")) ctlOut.smile = (ctlOut.smile || 0) + Math.max(0, smileBase);
    if (has("blink")) {                                              // lids: relaxed when calm or settled, a touch wider when engaged
      let lid = (1 - mood.arousal) * 0.08 + (settled ? 0.08 : 0) - Math.max(0, mood.engagement - 0.7) * 0.15;
      ctlOut.blink = (ctlOut.blink || 0) + lid;
    }
    if (has("browUp")) ctlOut.browUp = (ctlOut.browUp || 0) + Math.max(0, mood.engagement - 0.6) * 0.3;
    if (has("xSad") && mood.valence < 0) ctlOut.xSad = (ctlOut.xSad || 0) + Math.min(cfg.expr.sadMax, -mood.valence * cfg.expr.sadPerValence);   // a sad mood: inner brows up, corners down
    if (has("xSmileOpen") && mood.valence >= cfg.expr.joyValence && st.name !== "speaking" && !user.voice && refractory("joy", cfg.expr.joyRefractoryS) && rand() < 0.5) {
      openSmile(cfg.expr.joyOpen * persona.expressiveness, 2.2, 0.4); emit("cue", { name: "joy", t: T });   // joy: now and then an open smile between turns
    }
    const bv = breath.out;
    if (has("breath")) ctlOut.breath = (ctlOut.breath || 0) + bv;
    else { zoom -= cfg.breath.standInZoom * bv; pitch += cfg.breath.standInPitchDeg * bv; }   // stand-in: the bust swells toward the camera a hair
    // the reply gap: lips part slightly (mid 0.15) while thinking; gone before the first sound
    const anySpeech = ["ah", "wide", "oo", "ee", "mid", "press"].some(n => (dw[n] || 0) > 0.02);
    const wantLip = st.name === "thinking" && T - st.since > 0.5 && !anySpeech && !vs ? 0.15 : 0;
    lipPart += (wantLip - lipPart) * lagK(dt, (wantLip > lipPart ? 0.35 : 0.06)); if (anySpeech || vs) lipPart = Math.min(lipPart, 0.15 * Math.max(0, 1 - 20 * (dw.press || 0)));
    if (has("mid") && lipPart > 0.002) ctlOut.mid = (ctlOut.mid || 0) + lipPart;
    // (micro) lip gestures (press before a hedge, swallow, surprise, idle lip part): never while the driver shows speech or the clip plays
    if (MON) {
      const quiet = !anySpeech && !vs;
      if (!quiet) mic.lip = 0;
      if (quiet && mic.lip > 0.002 && has("mid")) ctlOut.mid = (ctlOut.mid || 0) + mic.lip;
      if (quiet) for (const n of Object.keys(mouthOut)) if (has(n)) ctlOut[n] = (ctlOut[n] || 0) + mouthOut[n];
    }
    if (sp && reply.active) {
      const P = cfg.prosody, open = ["ah", "wide", "oo", "ee", "mid"].filter(has), sum = open.reduce((s, n) => s + (dw[n] || 0), 0);
      // energy-scaled vowel opening (3.5.1): only on open vowels (sum > 0.2), never on a closure (press), and never past an opening sum of 1
      if (reply.ana && sum > 0.2 && (dw.press || 0) < 0.05) {
        const z = reply.ana.ezAt(clipTime()), g = clamp(1 + P.vowelGain * z, P.vowelMin, P.vowelMax), room = Math.max(sum, 1);
        let k = g; if (sum * k > room) k = room / sum;
        const fade = ss((sum - 0.2) / 0.15);
        for (const n of open) ctlOut[n] = (ctlOut[n] || 0) + (dw[n] || 0) * (k - 1) * fade;
      }
      // smiling speech (3.1.8): a held smile spreads the lips: part of oo moves to ee
      const sm = (ctlOut.smile || 0) + (dw.smile || 0);
      if (sm > 0.15 && has("oo") && has("ee") && (dw.oo || 0) > 0) { const d = cfg.smileShare * clamp(sm, 0, 1) * dw.oo; ctlOut.oo = (ctlOut.oo || 0) - d; ctlOut.ee = (ctlOut.ee || 0) + 0.8 * d; }
      // smiling speech with the trained corrective (xSmileAh: its still = ah 1 + smile 1): a share of the ah opening laughs, only while ah is open
      if (has("xSmileAh") && sm > 0.2 && (dw.press || 0) < 0.05) ctlOut.xSmileAh = (ctlOut.xSmileAh || 0) + Math.min(cfg.expr.smileAhMax, cfg.expr.smileAh * ss((sm - 0.2) / 0.5) * (dw.ah || 0));
    }
    // the open smile never fights the speech driver: gone on a closure, a fifth of it while she talks (the corrective above carries the laugh)
    if (MON) {                                                       // (micro, MOTION request 1) a continuous gate: no frame-to-frame chatter between words
      const openV = Math.max(dw.ah || 0, dw.wide || 0, dw.oo || 0, dw.ee || 0), closeF = Math.max(ss((dw.press || 0) / 0.3), ss((dw.mid || 0) / 0.2) * (1 - ss(openV / 0.1)));
      mic.spk += ((vs || anySpeech ? 1 : 0) - mic.spk) * lagK(dt, 0.08);
      const gT = (1 - closeF) * (1 - 0.8 * ss(mic.spk)); mic.og = gT < mic.og ? gT : mic.og + (gT - mic.og) * lagK(dt, 0.09);   // drops at once (gone on every closure), comes back eased: no flash between words
      if (ctlOut.xSmileOpen) ctlOut.xSmileOpen *= mic.og;
    } else if (ctlOut.xSmileOpen) {
      const closing = (dw.press || 0) > 0.02 || ((dw.mid || 0) > 0.02 && !["ah", "wide", "oo", "ee"].some(n => (dw[n] || 0) > 0.05));
      ctlOut.xSmileOpen *= closing ? 0 : (vs || anySpeech ? 0.2 : 1);
    }
    // caps: trained expressions stay modest; the mouth ones together under openMax
    const capX = { xBrowUp: cfg.expr.browMax, xFrown: cfg.expr.frownMax, xEyeSmile: cfg.expr.eyeSmileMax, xEyesWide: cfg.expr.wideMax, xSad: cfg.expr.sadMax, xSmileOpen: cfg.expr.openMax, xSmileAh: cfg.expr.smileAhMax };
    const tinyT = MON && tier === "tiny", openMax = tinyT ? Math.min(cfg.expr.openMax, cfg.expr.tinyOpenMax) : cfg.expr.openMax;
    if (tinyT) { capX.xSmileOpen = Math.min(capX.xSmileOpen, cfg.expr.tinyOpenMax); capX.xSmileAh = Math.min(capX.xSmileAh, cfg.expr.tinySmileAhMax); }
    for (const n of Object.keys(capX)) if (ctlOut[n] !== undefined) ctlOut[n] = clamp(ctlOut[n], 0, capX[n]);
    if ((ctlOut.xSmileOpen || 0) + (ctlOut.xSmileAh || 0) > openMax) { const f2 = openMax / ((ctlOut.xSmileOpen || 0) + (ctlOut.xSmileAh || 0)); if (ctlOut.xSmileOpen) ctlOut.xSmileOpen *= f2; if (ctlOut.xSmileAh) ctlOut.xSmileAh *= f2; }
    // (micro) the gaze shown: + the thinking search, + slow drift; the upper lid follows the eyes' pitch in the head (target minus head pitch)
    const g = gaze.onUser ? { x: user.pos ? user.pos.x : 0, y: user.pos ? user.pos.y : 0 } : { x: gaze.x, y: gaze.y };
    if (MON) {
      if (!gaze.onUser) { g.x += mic.thinkOff.x; g.y += mic.thinkOff.y; }
      if (mon("drift")) { const D = MC.drift; g.x += D.deg * mic.drift.x(T); g.y += 0.7 * D.deg * mic.drift.y(T); }
      if (mon("lid") && has("blink")) {
        const L = MC.lid, ey = (f.state && Array.isArray(f.state.gaze) ? f.state.gaze[1] : g.y) - pitch;
        const want = clamp(ey < 0 ? -ey * L.downPerDeg : -ey * L.upPerDeg, L.min, L.max);
        mic.lid += (want - mic.lid) * lagK(dt, L.tauS); ctlOut.blink = (ctlOut.blink || 0) + mic.lid;   // range-clamped below
        if (L.totalMax !== undefined && mic.lid > 0) ctlOut.blink = Math.min(ctlOut.blink, Math.max(L.totalMax, ctlOut.blink - mic.lid));   // the follow never takes the held lid past totalMax
      }
    }
    // clamp every control to its range (current + delta)
    for (const n of Object.keys(ctlOut)) {
      if (!has(n)) { delete ctlOut[n]; continue; }
      const r0 = ranges[n] || [-1, 1.4], r = n === "blink" ? [-0.25, Math.max(1, r0[1])] : r0, cur = dw[n] || 0, lo = n === "smile" ? 0 : r[0], hi = n === "smile" ? Math.min(r[1], 1) : r[1];
      ctlOut[n] = clamp(cur + ctlOut[n], lo, hi) - cur;
    }
    inStep = false;
    return { yaw: yaw * DEG, pitch: pitch * DEG, roll: roll * DEG, zoom, controls: { ...ctlOut }, gaze: g, blinkNow,
             debug: { state: st.name, onUser: gaze.onUser, gazeKind: gaze.kind, yawDeg: yaw, pitchDeg: pitch, rollDeg: roll, breath: bv } };
  }

  const api = {
    on, step, setState: (s, opts) => setState(s, { manual: true, ...opts }), get state() { return st.name; }, get time() { return T; },
    set auto(v) { st.auto = !!v; }, get auto() { return st.auto; },
    think() { setState("thinking"); }, speak, yield: yieldTurn, holdFloor, cue, endReply,
    heard: (lagS = 0) => heard(lagS),                               // (lf_duplex) how far the current reply got, without yielding
    setBargeIn(v) { cfg.bargeIn = mergeDeep(cfg.bargeIn || {}, normBargeIn(v)); if (!biOn() && BI.phase === "duck") { BI.phase = "off"; setOutGain(1, biCfg().restoreS ?? 0.25); } return { ...cfg.bargeIn }; },
    get bargeIn() { return { ...biCfg(), phase: BI.phase, gain: BI.gain }; },
    setEchoGate(v) { cfg.echoGate = mergeDeep(cfg.echoGate || {}, v === true ? { enabled: true } : v === false || !v ? { enabled: false } : { enabled: v.enabled !== false, ...v }); if (!egOn()) { EG.open = true; EG.mode = "off"; } return { ...cfg.echoGate }; },
    get echoGate() { return { enabled: egOn(), mode: egOn() ? EG.mode : "off", open: !egOn() || EG.open, excessDb: EG.excess, micDb: EG.micNow, echoDb: EG.mode === "echo" || EG.mode === "echo-bands" ? EG.pred : null, floorDb: EG.floor, estimate: EG.est ? { ...EG.est } : null }; },
    user: userEvent,                                                // {type: speechstart|pause|speechend|turnend|level, ...}
    setUser(p) { if (p.pos) user.pos = { x: +p.pos.x || 0, y: +p.pos.y || 0 }; if ("present" in p) { const was = user.present; user.present = p.present; if (p.present && was === false) { memo.visits++; notice(); } } if ("smile" in p) { if (p.smile > 0.5 && refractory("mirrorSmile", 6)) smile(0.12 + 0.12 * persona.expressiveness, 2.4, 0.6); } },
    setMood(m) { for (const k of ["valence", "arousal", "engagement"]) if (k in m) moodT[k] = clamp(+m[k], k === "valence" ? -1 : 0, 1); },
    get mood() { return { ...mood }; }, persona,
    glanceAt(x, y, dur = 0.8) { if (st.name === "speaking" || st.name === "listening" && user.voice) return false; if (!refractory("pointer", 4)) return false; gaze.override = { until: T + dur }; setGaze(false, dur, "pointer", { x, y, head: -clamp(x * 0.2, -3, 3) }); return true; },
    noticeUser: notice, signature,
    // (micro) idle director: setDirector(true | false | { ...DEFAULT_BEHAVIOUR.director overrides }); pauseDirector(s) e.g. while the user drags
    setDirector(v) { if (v && typeof v === "object") { DIR.cfg = mergeDeep(DIR.cfg, v); DIR.on = v.enabled !== false; } else DIR.on = !!v; return DIR.on; },
    pauseDirector(s = 3) { DIR.pauseUntil = Math.max(DIR.pauseUntil, T + s); },
    get director() { return { enabled: DIR.on, log: DIR.log.slice() }; },
    get micro() { return MON; },
    // (micro) the reply's text is known (LLM done, TTS still working): an answer that opens with a hedge ("Well, ...", "Hmm", "Honestly") presses the
    // lips now, during the wait. Tags are fine in the text. Returns true when it reacted. No-op with micro off.
    preview(text) {
      if (!mon("hedgePress") || st.name === "speaking") return false;
      const clean = parseTags(String(text || "")).text, m = /^\s*([A-Za-z']+)\s*([,.!?…-])?/.exec(clean); if (!m) return false;
      const f = m[1].toLowerCase(), lists = MC.wordLists || MICRO_WORDS;
      if (!(lists.hedge.includes(f) && (m[2] === "," || m[2] === "…" || m[2] === "-" || ["hmm", "um", "uh"].includes(f)))) return false;
      if (!refractory("hedgePreview", 4)) return false;
      const H = MC.hedgePress; pulse("mouth:press", H.durS + 0.1, H.amount, bump, T + 0.1); if (has("xFrown")) pulse(ctl("xFrown"), 0.9, 0.08, env(0.9, 0.2, 0.4), T + 0.05);
      emit("micro", { name: "hedgepress", t: T }); return true;
    },
    remember(m) { Object.assign(memo, m || {}); if (memo.visits > 1 && !memo.greeted) { memo.greeted = true; smile(0.3, 2.6, 0.5); brow(0.4, 0.9); } },
    get memory() { return { ...memo }; },
    get debug() { return { state: st.name, gaze: { ...gaze }, breath: breath.v, pulses: pulses.length, user: { ...user }, reply: { active: reply.active, end: reply.end, yielded: reply.yielded } }; }
  };
  return api;
}

function mergeDeep(a, b) {
  if (Array.isArray(b)) return b.slice();
  if (!b || typeof b !== "object") return b === undefined ? (a && typeof a === "object" ? mergeDeep({}, a) : a) : b;
  const o = Array.isArray(a) ? a.slice() : { ...(a || {}) };
  for (const k of Object.keys(b)) o[k] = a && typeof a[k] === "object" && a[k] !== null && !Array.isArray(a[k]) ? mergeDeep(a[k], b[k]) : (Array.isArray(b[k]) ? b[k].slice() : b[k]);
  for (const k of Object.keys(o)) if (o[k] && typeof o[k] === "object" && !Array.isArray(o[k]) && !(b && k in b)) o[k] = mergeDeep({}, o[k]);
  return o;
}

// ------------------------------------------------------------------ the viewer adapter
// createBehaviour(viewer, { persona, seed, random, config, clock, enabled }) -> the engine's API plus:
//   enable(on) / enabled, attachListener(src) (an ATTEND listener with on(), an AnalyserNode, or null), attachAttention(att), destroy(), mode
// With the layer API (viewer.addLayer) the engine's output is added each frame. Without it (an older viewer): a reduced stand-in that moves the
// pose and holds gaze / lid / brow controls from the frame event (no mouth deltas: they would override the speech driver).
export function createBehaviour(viewer, o = {}) {
  const ctlList = typeof viewer.controlNames === "function" ? viewer.controlNames() : (viewer.controls || []).map(c => c.name);
  const ranges = {}; for (const c of viewer.controls || []) ranges[c.name] = [c.min, c.max];
  const yawLim = () => { const L = viewer.limits; return L && L.yaw ? L.yaw[1] / DEG : 35; };
  const canShake = () => Math.abs((viewer.basePose ? viewer.basePose.yaw : 0) / DEG) + 4 <= Math.min(20, yawLim());
  const canWink = () => Math.abs((viewer.basePose ? viewer.basePose.yaw : 0) / DEG) <= 20;
  const nG = viewer.info && Number.isFinite(viewer.info.n) ? viewer.info.n : null, tinyMax = ((o.config && o.config.expr) || {}).tinyMaxGaussians ?? DEFAULT_BEHAVIOUR.expr.tinyMaxGaussians;
  const tier = o.tier ?? (nG !== null && nG <= tinyMax ? "tiny" : null);   // (micro) the tiny tier gets lower open-smile caps
  // (lf_duplex) barge-in output: the host's setGain(g, rampS) / GainNode / AudioParam, else the viewer's output gain (after the driver's analyser tap,
  // so ducking never changes what the loudness driver hears); pause: the host's pause(), else the viewer's attached media element
  const BIo = o.bargeIn && typeof o.bargeIn === "object" ? o.bargeIn : {};
  const audio = {
    setGain: typeof BIo.setGain === "function" ? BIo.setGain : BIo.gain ? (g, s) => rampGain(BIo.gain, g, s)
      : (g, s) => (typeof viewer.setOutputGain === "function" ? viewer.setOutputGain(g, { rampS: s }) : false),
    pause: typeof BIo.pause === "function" ? BIo.pause : () => (typeof viewer.pauseAudio === "function" ? viewer.pauseAudio() : false)
  };
  const eng = createEngine({ ...o, tier, controls: ctlList, ranges, canShake, canWink, limits: () => viewer.limits || null, audio });
  let enabled = o.enabled !== false, listener = null, offs = [], attention = null, savedPreset = null, last = null;
  const mode = typeof viewer.addLayer === "function" ? "layer" : "stub";
  const AC = { buf: null };
  function pollListener(dt) {
    if (!listener || listener.kind !== "analyser") return;
    const an = listener.node; if (!AC.buf || AC.buf.length !== an.fftSize) AC.buf = new Float32Array(an.fftSize || 2048);
    an.getFloatTimeDomainData(AC.buf); let e = 0; for (let i = 0; i < AC.buf.length; i++) e += AC.buf[i] * AC.buf[i];
    const dbv = 10 * Math.log10(e / AC.buf.length + 1e-12), t = eng.time;
    const sr = (an.context && an.context.sampleRate) || 48000;
    // the end-of-turn pitch (question?) from the last voiced frames
    if (listener.vad.speaking && dbv > -50) { const p = pitchMcLeod(AC.buf.subarray(AC.buf.length - Math.min(AC.buf.length, Math.round(sr * 0.04))), sr); if (p.clarity > 0.75) { listener.f0.push({ t, st: 12 * Math.log2(p.f0 / 100) }); if (listener.f0.length > 400) listener.f0.shift(); } }
    eng.user({ type: "level", level: listener.vad.level, db: dbv });   // (lf_iriscode) db: the echo gate (unused while it is off)
    for (const ev of listener.vad.feed(dbv, dt, t)) {
      if (ev.type === "turnend") ev.question = isQuestion(listener.f0, ev.t0);
      eng.user(ev);
    }
  }
  function isQuestion(f0, tEnd) {                                   // the last 0.4 s of voice rose by > 2 semitones over the turn median
    const tail = f0.filter(p => p.t > tEnd - 0.45 && p.t <= tEnd), all = f0.map(p => p.st); if (tail.length < 4 || all.length < 10) return false;
    const a = tail.slice(0, tail.length >> 1).map(p => p.st), b = tail.slice(tail.length >> 1).map(p => p.st);
    return median(b) - median(a) > 1.5 && median(b) > median(all) + 1.5;
  }
  let stubPrev = { yaw: 0, pitch: 0, zoom: 0 }, stubHeld = new Set();
  function layer(fr) {
    if (!enabled) return null;
    pollListener(fr.dt ?? 1 / 60);
    const dw = fr.driverWeights && !Array.isArray(fr.driverWeights) ? fr.driverWeights : arrToObj(fr.driverWeights);
    last = eng.step({ ...fr, driverWeights: dw });
    const out = { ...last }; delete out.debug; return out;
  }
  function arrToObj(a) { const o2 = {}; if (a) ctlList.forEach((n, i) => { o2[n] = a[i]; }); return o2; }
  // stub: no layer API. Pose offsets ride on the base pose; gaze -> gazeX / gazeY units (about 40 deg per unit; replaced by the layer API)
  let stubT = null;
  function stubFrame(info) {
    if (!enabled) return;
    const now = performance.now(), dt = stubT ? Math.min(0.25, (now - stubT) / 1000) : 1 / 60; stubT = now;
    const w = viewer.getWeights ? viewer.getWeights() : null;
    const outp = layer({ dt, speaking: !!info.speaking, driverWeights: w ? arrToObj(w) : {} });
    if (!outp) return;
    const bp = viewer.basePose; viewer.setPose({ yaw: bp.yaw - stubPrev.yaw + outp.yaw, pitch: bp.pitch - stubPrev.pitch + outp.pitch, zoom: bp.zoom - stubPrev.zoom + outp.zoom });
    stubPrev = { yaw: outp.yaw, pitch: outp.pitch, zoom: outp.zoom };
    const set = {}, rest = n => { const c = (viewer.controls || []).find(c2 => c2.name === n); return c ? c.rest || 0 : 0; };
    if (ctlList.includes("gazeX") && outp.gaze) { set.gazeX = rest("gazeX") + outp.gaze.x / 40; set.gazeY = rest("gazeY") + outp.gaze.y / 40; }
    for (const n of ["browUp", "furrow", "breath", "xBrowUp", "xFrown", "xEyesWide", "xSad", "xEyeSmile"]) if (outp.controls[n] !== undefined) set[n] = outp.controls[n];
    try { if (Object.keys(set).length) { viewer.setControls(set); for (const k of Object.keys(set)) stubHeld.add(k); } } catch (e) { /* unknown control */ }
  }
  function tunePreset(on) {
    if (!viewer.getPreset || !viewer.setPreset) return;
    if (on) {
      if (!savedPreset) savedPreset = viewer.getPreset();
      const p = viewer.getPreset();
      p.idle.sway.enabled = false;                                   // replaced by band-limited noise (3.1.9)
      p.idle.gaze.aversion.enabled = false;                          // aversions are scheduled by state
      if (p.speech && p.speech.beat) { p.speech.beat.nodDeg = 0; p.speech.beat.enabled = false; }   // beats and the phrase-end settle: replaced by prosody nods (3.1.4)
      if (p.idle.blink && "halfChance" in p.idle.blink) { p.idle.blink.halfChance = 0.12; p.idle.blink.gazeDipDeg = 1.5; }   // the viewer's blink quality (3.1.10), off in its defaults
      const ibiCV = ((o.config || {}).micro || {}).blinkIbiCV; if (p.idle.blink && Number.isFinite(ibiCV) && ibiCV >= 0) p.idle.blink.ibiCV = ibiCV;   // (lf_iriscode) opt-in
      // the viewer's eye model would turn the head after large saccades (leadHead) and blink on them: this layer does both itself (bounded head
      // acceleration, gaze-shift blinks counted in the blink budget), so the viewer's are off while enabled (doubled, they gave a 4 deg head step)
      if (p.idle.eyes || "eyes" in p.idle) { p.idle.eyes = { ...(p.idle.eyes || {}), leadHead: { ...((p.idle.eyes || {}).leadHead || {}), enabled: false }, blinkOnSaccadeChance: 0 }; }
      viewer.setPreset(p);
    } else if (savedPreset) {
      const p = viewer.getPreset(), s = savedPreset;                 // restore only what was changed here; driver settings stay as the page has them now
      p.idle.sway.enabled = s.idle.sway.enabled; p.idle.gaze.aversion.enabled = s.idle.gaze.aversion.enabled; p.idle.blink.intervalS = s.idle.blink.intervalS; p.idle.blink.intervalSpeakingS = s.idle.blink.intervalSpeakingS;
      if (p.speech && p.speech.beat && s.speech && s.speech.beat) { p.speech.beat.nodDeg = s.speech.beat.nodDeg; p.speech.beat.enabled = s.speech.beat.enabled; }
      if (p.idle.blink && s.idle.blink && "halfChance" in s.idle.blink) { p.idle.blink.halfChance = s.idle.blink.halfChance; p.idle.blink.gazeDipDeg = s.idle.blink.gazeDipDeg; }
      if (p.idle.blink && s.idle.blink && "ibiCV" in p.idle.blink) { if ("ibiCV" in s.idle.blink) p.idle.blink.ibiCV = s.idle.blink.ibiCV; else delete p.idle.blink.ibiCV; }   // (lf_iriscode)
      if ("eyes" in s.idle || p.idle.eyes) p.idle.eyes = s.idle.eyes ? JSON.parse(JSON.stringify(s.idle.eyes)) : p.idle.eyes;
      viewer.setPreset(p); savedPreset = null;
    }
  }
  eng.on("blinkrate", e => {
    if (!enabled || !viewer.getPreset) return; const p = viewer.getPreset();
    if (e.state === "speaking") p.idle.blink.intervalSpeakingS = e.intervalS; else p.idle.blink.intervalS = e.intervalS;
    viewer.setPreset(p);
  });
  function attach() {
    if (mode === "layer") viewer.addLayer(layer);
    else offs.push(viewer.on("frame", stubFrame));
    for (const ev of ["speechstart", "speechend"]) if (viewer.on) { const off = viewer.on(ev, () => {}); if (typeof off === "function") offs.push(off); }
  }
  function detach() {
    if (mode === "layer" && viewer.removeLayer) viewer.removeLayer(layer);
    for (const f of offs.splice(0)) f();
    if (mode === "stub") { const bp = viewer.basePose; viewer.setPose({ yaw: bp.yaw - stubPrev.yaw, pitch: bp.pitch - stubPrev.pitch, zoom: bp.zoom - stubPrev.zoom }); stubPrev = { yaw: 0, pitch: 0, zoom: 0 }; const rel = {}; for (const k of stubHeld) rel[k] = null; try { viewer.setControls(rel); } catch (e) { /* */ } stubHeld.clear(); }
  }
  if (enabled) { tunePreset(true); attach(); }
  const api = Object.create(eng);
  Object.defineProperties(api, Object.getOwnPropertyDescriptors({
    mode, engine: eng,
    get enabled() { return enabled; },
    enable(on) { on = !!on; if (on === enabled) return enabled; enabled = on; if (on) { tunePreset(true); attach(); } else { detach(); tunePreset(false); } return enabled; },
    // the user's voice: an ATTEND listener ({on(ev, fn)}), an AnalyserNode (polled each frame by the own detector), or null
    attachListener(src) {
      if (listener && listener.offs) for (const f of listener.offs) try { f(); } catch (e) { /* */ }
      listener = null; if (!src) return;
      if (typeof src.getFloatTimeDomainData === "function") { listener = { kind: "analyser", node: src, vad: createVoiceDetector(o.vad || {}), f0: [] }; return; }
      if (typeof src.on === "function") {
        const offs2 = [], hook = (ev, fn) => { const r = src.on(ev, fn); if (typeof r === "function") offs2.push(r); };
        // ATTEND's times are its own audio clock: re-anchor them on the engine's clock (now minus how long ago)
        hook("level", x => eng.user({ type: "level", level: typeof x === "number" ? x : x && Number.isFinite(x.db) ? clamp((x.db - (x.floorDb ?? -70) - 6) / 30, 0, 1) : (x && x.level) || 0,
                                      db: x && typeof x === "object" ? x.db : undefined, tl: x && typeof x === "object" ? x.t : undefined, floorDb: x && typeof x === "object" ? x.floorDb : undefined,
                                      bands: x && typeof x === "object" ? x.bands : undefined }));   // (lf_iriscode) db / t / floor: the echo gate
        hook("speechstart", () => eng.user({ type: "speechstart", t0: eng.time }));
        hook("speechend", () => eng.user({ type: "speechend", t0: eng.time - 0.12 }));
        hook("pause", x => { if (x && x.final) return; eng.user({ type: "pause", t0: eng.time - ((x && x.duration) || 0.25) }); });
        hook("turnend", x => eng.user({ type: "turnend", t0: eng.time - ((x && x.silence) || 0.9), turnLen: x && x.turnDuration }));
        listener = { kind: "attend", src, offs: offs2 };
      }
    },
    // ATTEND camera attention: face position (deg), smile, presence
    attachAttention(att) {
      if (attention && attention.offs) for (const f of attention.offs) try { f(); } catch (e) { /* */ }
      attention = null; if (!att) { eng.setUser({ pos: { x: 0, y: 0 } }); return; }
      const offs2 = [], hook = (ev, fn) => { const r = att.on(ev, fn); if (typeof r === "function") offs2.push(r); };
      hook("face", x => { if (x) eng.setUser({ pos: { x: x.x ?? (x.pos && x.pos.x) ?? 0, y: x.y ?? (x.pos && x.pos.y) ?? 0 } }); });
      hook("smile", x => eng.setUser({ smile: typeof x === "number" ? x : (x && (x.smile ?? x.value)) || 0 }));
      hook("present", () => eng.setUser({ present: true })); hook("absent", () => eng.setUser({ present: false }));
      attention = { att, offs: offs2 };
    },
    get last() { return last; },
    destroy() { api.attachListener(null); api.attachAttention(null); if (enabled) { detach(); tunePreset(false); } enabled = false; }
  }));
  return api;
}

export default { bandLevels, ECHO_BANDS, createBehaviour, createEngine, heardSoFar, rampGain, makeSmoothFollower, analyseClip, analyseClipAsync, analyseClipSteps, pitchMcLeod, parseTags, anchorCues, timingWords, microWordCues, MICRO_WORDS, LEGACY_TAGS, makePersona, createVoiceDetector, seededRandom, makeNoise, makeFollower, DEFAULT_PERSONA, DEFAULT_BEHAVIOUR, TAGS, STATES, BEHAVIOUR_VERSION };
