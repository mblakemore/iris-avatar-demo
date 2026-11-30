// The demo's personas: Iris and five fictional ones. Each persona has a morph pair with Iris (a, b: the same rows in the same order, so the
// viewer blends them row by row on the GPU; a is Iris's side, built to match that persona's b) and a standalone model (solo), used in the grid
// and instead of the morph when the browser has only the CPU renderer. All files here are the small (phone) tier, to keep the site light.
const P = "personas/";
export const PERSONAS = [
  { id: "iris",  name: "Iris",      sub: "the live model",          pron: "her", solo: "iris_small.bin" },
  { id: "b",     name: "Persona B", sub: "woman, edited from Iris", pron: "her", a: P + "morph_b_A.bin",     b: P + "morph_b_B.bin",     solo: P + "persona_b_small.bin" },
  { id: "theo",  name: "Theo",      sub: "man, 50s",                pron: "him", a: P + "morph_theo_A.bin",  b: P + "morph_theo_B.bin",  solo: P + "persona_theo_hq_small.bin" },
  { id: "meera", name: "Meera",     sub: "woman, 60s",              pron: "her", a: P + "morph_meera_A.bin", b: P + "morph_meera_B.bin", solo: P + "persona_meera_hq_small.bin" },
  { id: "nova",  name: "Nova",      sub: "android",                 pron: "it",  a: P + "morph_nova_A.bin",  b: P + "morph_nova_B.bin",  solo: P + "persona_nova_small.bin" },
  { id: "jun",   name: "Jun",       sub: "man, 30s",                pron: "him", a: P + "morph_jun_A.bin",   b: P + "morph_jun_B.bin",   solo: P + "persona_jun_hq_small.bin" },
];
export const GRID = "grid";
export const byId = id => PERSONAS.find(p => p.id === id) || null;
// the persona dropdown: one entry per persona, then the grid
export function fillPicker(sel, current) {
  for (const p of PERSONAS) sel.add(new Option(p.id === "iris" ? "Iris" : "Iris → " + p.name, p.id));
  sel.add(new Option("All personas (grid)", GRID));
  sel.value = current;
}
