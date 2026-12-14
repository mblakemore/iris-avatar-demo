// The demo's avatars: Iris and eight fictional personas. Each has a full model (desktop) and a small one (phones, and the grid).
// ver: the model's version, shown next to its name (main page) and under it (grid).
// voice: the persona speaks its own recording of the two lines (voices/<voice>_hello / _story .mp3 + .json, ElevenLabs stock male voices); without one, Iris's.
const P = "personas/";
export const PERSONAS = [
  { id: "iris",  name: "Iris",      sub: "the live model",          pron: "her", full: "iris.bin",                    small: "iris_small.bin" },
  { id: "b",     name: "Persona B", sub: "woman, edited from Iris", pron: "her", full: P + "persona_b.bin",        small: P + "persona_b_small.bin" },
  { id: "theo",  name: "Theo",      sub: "man, 50s",                pron: "him", full: P + "persona_theo_hq.bin",  small: P + "persona_theo_hq_small.bin", voice: "theo" },
  { id: "meera", name: "Meera",     sub: "woman, 60s",              pron: "her", full: P + "persona_meera_hq.bin", small: P + "persona_meera_hq_small.bin" },
  { id: "nova",  name: "Nova",      sub: "android",                 pron: "it",  full: P + "persona_nova.bin",     small: P + "persona_nova_small.bin" },
  { id: "jun",   name: "Jun",       sub: "man, 30s",                pron: "him", full: P + "persona_jun_m.bin",   small: P + "persona_jun_m_small.bin", voice: "jun" },
  { id: "sofia", name: "Sofia",     sub: "woman, late 20s",         pron: "her", full: P + "persona_sofia.bin",     small: P + "persona_sofia_small.bin", ver: "v8" },
  { id: "marcus", name: "Marcus",   sub: "man, early 30s",          pron: "him", full: P + "persona_marcus.bin",    small: P + "persona_marcus_small.bin", voice: "marcus", ver: "v4" },
  { id: "nami",  name: "Nami",      sub: "water spirit, 20s",       pron: "her", full: P + "persona_nami.bin",      small: P + "persona_nami_small.bin", ver: "v1" },
];
export const GRID = "grid";
export const byId = id => PERSONAS.find(p => p.id === id) || null;
// the persona dropdown: one entry per avatar, then the grid
export function fillPicker(sel, current) {
  for (const p of PERSONAS) sel.add(new Option(p.name, p.id));
  sel.add(new Option("All personas (grid)", GRID));
  sel.value = current;
}
