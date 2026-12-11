// The demo's two recorded lines, the guided tour and the head-motion settings, shared by the main page and the grid.
import { parseTags, anchorCues, makePersona } from "./openiris-behaviour.js";

// HEAD MOTION: nods, head turns and tilts about 35 % larger than the behaviour module's defaults (amounts only; timing and frequency unchanged).
// Everything stays inside the viewer's head limits (FREE_HEAD: pitch +-3, roll -1..4 deg); the module clamps nods short of them.
export const HEAD_GAIN = 1.35;
export const BEHAVIOUR_CONFIG = {
  prosody: { nodDeg: [1.35, 3.5],                 // accent nods while she speaks (default [1.0, 2.6])
             pitchDegPerZ: 1.2, pitchUpMax: 2.15, pitchDownMax: 1.35 },   // the head following her voice's pitch (default 0.9, 1.6, 1.0)
  lively: { speechHead: { yawDeg: [1.1, 2.15], rollDeg: [0.8, 1.6],          // turn and tilt on stressed words (default [0.8, 1.6], [0.6, 1.2])
                          phrasePitchDeg: 0.68, phraseRollDeg: 1.08 },       // the settle at a phrase end (default 0.5, 0.8)
            pink: { octaves: [[0.8, 0.12], [1.7, 0.054]] } },               // fine idle sway (default amplitudes 0.09, 0.04)
  micro: { shift: { yawDeg: 2.15, rollDeg: [-0.68, 2.0], pitchDeg: 0.8 } },  // idle posture shifts (default 1.6, [-0.5, 1.5], 0.6)
};
// a page's persona for createBehaviour: the same seeded persona as { seed } gives, with a deeper nod (the tour's nods; the module caps a nod at 3 deg)
export const personaFor = seed => { const p = makePersona(seed, { seed }); return { ...p, nodDeg: p.nodDeg * HEAD_GAIN }; };

// the clip time you HEAR: the element's clock minus the viewer's audio latency (output latency + its lookahead delay, ~0.25 s), the same
// correction the mouth makes. Head beats, expression cues and tour moves run on it, so they land on their words instead of ~0.25 s early.
// Clamped at 0 at the start; once the clip has ended, its whole length has been heard.
export const heardTime = (a, v) => a.ended && Number.isFinite(a.duration) ? a.duration : Math.max(0, a.currentTime - (v.audioLatency || 0));

export const REST_MOOD = { valence: 0.25, arousal: 0.45, engagement: 0.7 };
export const STORY_MOOD = { valence: 0.35, arousal: 0.6, engagement: 0.85 };

// each line: its audio, its character timings (lip sync) and the same text written with expression tags, as an LLM would write it
// ([smile], [laugh], [concern], ...): the tags are stripped from the text and timed on its words. tour: the line has the guided tour's moves.
// p: the persona (personas.js). One with a voice speaks its own recording of the same two lines (the greeting with its own name); the tour's
// moves are timed on Iris's recording (ref) and moved onto the same words of the persona's (C.tmap, see timeMap).
export const lines = (p) => {
  const v = p && p.voice, name = v ? p.name : "Iris", dir = v ? `voices/${v}_` : null;
  return {
    hello: { audio: v ? dir + "hello.mp3" : "sample.mp3", json: v ? dir + "hello.json" : "sample.json",
      tagged: `Hello, [smile] I'm ${name}. Drag to turn my head, scroll to zoom, and click the button [brow] whenever you'd like to hear me speak. [smile]` },
    // "Show me what you can do": a guided tour, each move timed on her words
    story: { audio: v ? dir + "story.mp3" : "sample2.mp3", json: v ? dir + "story.json" : "sample2.json", ref: v ? "sample2.json" : null,
      mood: STORY_MOOD, tagged: "", tour: true },
  };
};

// the same text in another voice: a map from a time in the reference recording (Iris's, which the tour's moves are timed on) to the time the
// same character is spoken in this one. Null when the texts differ.
export function timeMap(ref, timings) {
  if (!ref || !timings || ref.length !== timings.length || ref.some((c, i) => c.char !== timings[i].char)) return null;
  return t => {
    if (t <= ref[0].start) return timings[0].start;
    let lo = 0, hi = ref.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (ref[m].start <= t) lo = m; else hi = m - 1; }
    const r = ref[lo], q = timings[lo], d = r.end - r.start, f = d > 0 ? Math.min(1, (t - r.start) / d) : 0;
    return q.start + f * (q.end - q.start);
  };
}

// fetch a line's timings and audio once (C.ready): C.timings, C.cues (the tags anchored on the words), C.pcm / C.rate (for the head motion from
// the voice's pitch) and, with wordsFromTimings, C.capWords (the caption's words)
export function loadLine(C, wordsFromTimings) {
  if (C.ready) return C.ready;
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  return C.ready = (async () => {
    try { C.line = await (await fetch(C.json)).json(); } catch { C.line = null; }
    C.timings = C.line && C.line.timings;
    C.cues = []; if (C.timings) { const P = parseTags(C.tagged); if (P.text === C.line.text) C.cues = anchorCues(P.tags, C.timings); }
    C.tmap = null; if (C.ref && C.timings) { try { C.tmap = timeMap((await (await fetch(C.ref)).json()).timings, C.timings); } catch {} }
    if (wordsFromTimings) {
      const words = C.timings ? wordsFromTimings(C.timings) : [], shown = C.line ? C.line.text.split(/\s+/) : [];
      C.capWords = shown.length === words.length ? shown : words.map(w => w.text);
    }
    C.rate = 16000;
    try {
      const buf = await (await fetch(C.audio)).arrayBuffer(), ab = await new OAC(1, 1, C.rate).decodeAudioData(buf);
      C.pcm = new Float32Array(ab.length); for (let c = 0; c < ab.numberOfChannels; c++) { const d = ab.getChannelData(c); for (let i = 0; i < C.pcm.length; i++) C.pcm[i] += d[i] / ab.numberOfChannels; }
      C.rate = ab.sampleRate;
    } catch { C.pcm = null; }
    return C;
  })();
}

// the tour for one viewer: its own head-turn and gaze layer, and the moves fired on the clip's clock (seconds into sample2).
// ctl: { cue(name, opts), setMood(mood), blink() } on that viewer's behaviour and viewer. Add tour.layer to the viewer AFTER the behaviour's own
// layer (createBehaviour), so the tour's head turns and gaze win while set: v.addLayer(() => tour.layer(heardTimeWhilePlayingTheTour or null)).
export function createTour(ctl) {
  const cue = (name, strength, dur) => ctl.cue(name, dur ? { strength, dur } : { strength });
  const head = { y: 0, p: 0, ty: 0, tp: 0 }; let headT = performance.now(), gazeAt = null, at = 0;
  const turn = (yawDeg, pitchDeg) => { head.ty = yawDeg; head.tp = pitchDeg; };
  const look = (x, y, pitchDeg = 0) => { gazeAt = x === null ? null : { x, y }; head.tp = x === null ? 0 : pitchDeg; };
  const steps = [
    [3.45, () => { turn(27, 0); look(14, 0); }], [5.0, () => look(null)], [5.65, () => turn(0, 0)],      // "turn my head to the side... and back to you"
    [7.35, () => look(0, 14, 4)], [9.3, () => look(0, -12, -4)], [10.6, () => look(null)],                // "look up... and down"
    [11.85, () => { cue("surprise", 1, 1.9); cue("wide", 1, 1.9); }],                                     // "open my eyes wide! Like this!"
    [14.55, () => cue("brow", 1, 1.5)],                                                                    // "raise my eyebrows..."
    [15.85, () => cue("frown", 1, 1.9)],                                                                   // "or frown"
    [18.35, () => { cue("hmm", 1, 1.6); cue("thinks", 1, 1.4); }],                                         // "Hmm..."
    [19.85, () => { ctl.setMood({ valence: -0.9, arousal: 0.3, engagement: 0.7 }); cue("sad", 1, 2.6); }], // "a little sad. Like this."
    [22.6, () => { ctl.setMood(STORY_MOOD); cue("warm", 0.8, 1.2); }],
    [23.35, () => cue("smile", 1, 1.0)],                                                                   // "rather smile."
    [24.15, () => cue("laugh", 1, 2.4)],                                                                   // (laughs) "And I can laugh!"
    [26.8, () => cue("nod", 1)], [27.55, () => cue("nod", 0.7)],                                           // "nod... yes"
    [28.95, () => cue("shake", 1.35)],                                                                        // "shake my head... no"
    [31.3, () => ctl.blink()], [31.9, () => cue("smile", 0.6, 1.2)],                                       // "blink, slowly"
    [33.3, () => cue("warm", 1, 2.6)],                                                                     // "Thanks for watching!"
  ];
  let T = steps.map(s => s[0]);
  return {
    // from clip time t0 (0 = the beginning); moves already past are skipped, not fired. map: the clip's timeMap when it is another voice's recording
    start(t0 = 0, map = null) { T = steps.map(s => map ? map(s[0]) : s[0]); at = 0; while (at < T.length && T[at] <= t0) at++; },
    reset() { head.ty = 0; head.tp = 0; gazeAt = null; },                   // back to facing you (eased)
    // t: the clip's clock while the tour plays, else null (no moves fired; the head keeps easing to its targets)
    layer(t) {
      const now = performance.now(), dt = Math.min(0.1, (now - headT) / 1000), k = 1 - Math.exp(-dt / 0.28); headT = now;
      if (t !== null && t !== undefined) { while (at < steps.length && t >= T[at]) steps[at++][1](); }
      head.y += (head.ty - head.y) * k; head.p += (head.tp - head.p) * k;
      return gazeAt ? { yawDeg: head.y, pitchDeg: head.p, gaze: gazeAt } : { yawDeg: head.y, pitchDeg: head.p };
    },
    get steps() { return steps.map(s => s[0]); },
  };
}
