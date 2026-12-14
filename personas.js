// The demo's avatars: Iris and four fictional personas. Each has a full model (desktop) and a small one (phones, and the grid).
// ver: the model's version, shown next to its name (main page) and under it (grid).
// voice: the persona speaks its own recording of the two lines (voices/<voice>_hello / _story .mp3 + .json, an ElevenLabs stock male voice); without one, Iris's.
const P = "personas/";
export const PERSONAS = [
  { id: "iris",  name: "Iris",      sub: "the live model",          pron: "her", full: "iris.bin",                    small: "iris_small.bin" },
  { id: "nova",  name: "Nova",      sub: "android",                 pron: "it",  full: P + "persona_nova.bin",     small: P + "persona_nova_small.bin" },
  { id: "sofia", name: "Sofia",     sub: "woman, late 20s",         pron: "her", full: P + "persona_sofia.bin",     small: P + "persona_sofia_small.bin", ver: "v8" },
  { id: "marcus", name: "Marcus",   sub: "man, early 30s",          pron: "him", full: P + "persona_marcus.bin",    small: P + "persona_marcus_small.bin", voice: "marcus", ver: "v4" },
  { id: "nami",  name: "Nami",      sub: "water spirit, 20s",       pron: "her", full: P + "persona_nami.bin",      small: P + "persona_nami_small.bin", ver: "v2" },
];
export const GRID = "grid";
export const byId = id => PERSONAS.find(p => p.id === id) || null;
// the persona dropdown: one entry per avatar, then the grid
export function fillPicker(sel, current) {
  for (const p of PERSONAS) sel.add(new Option(p.name, p.id));
  sel.add(new Option("All personas (grid)", GRID));
  sel.value = current;
}
