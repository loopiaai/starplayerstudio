import assert from "node:assert/strict";
import { test, after } from "node:test";
import { build } from "esbuild";
import { mkdtemp, rm, access, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const temp = await mkdtemp(path.join(tmpdir(), "commentary-language-"));
after(() => rm(temp, { recursive: true, force: true }));
const root = path.resolve(import.meta.dirname, "..");
await build({
  entryPoints: ["commentaryLanguage", "commentaryPersonalisation", "broadcastAudio", "voiceCatalogue"].map(name => path.join(root, "src/lib", `${name}.ts`)),
  bundle: true, platform: "node", format: "esm", outdir: temp, packages: "external",
});
const load = name => import(pathToFileURL(path.join(temp, `${name}.js`)));
const { commentaryLanguage, commentaryLanguages } = await load("commentaryLanguage");
const { ensurePersonalisation, mentionsName } = await load("commentaryPersonalisation");
const { broadcastSpeechRequest } = await load("broadcastAudio");
const { voiceCatalogue } = await load("voiceCatalogue");

test("only supported languages are accepted, including Brazilian Portuguese", () => {
  assert.deepEqual(commentaryLanguages, ["en", "es", "pt-BR", "ar"]);
  for (const language of commentaryLanguages) assert.equal(commentaryLanguage(language), language);
  assert.throws(() => commentaryLanguage("pt"));
  assert.throws(() => commentaryLanguage("fr"));
});

test("localised introductions preserve names without introducing English filler", () => {
  const introductions = { en: "Here we go!", es: "¡Vamos allá!", "pt-BR": "Vamos nessa!", ar: "هيا بنا!" };
  for (const [language, ending] of Object.entries(introductions)) {
    const result = ensurePersonalisation([{ startSeconds: 2, targetDurationSeconds: 3, spokenText: "…", delivery: "building" }], ["José", "نادي الأمل"], language);
    assert.equal(result[0].spokenText, `José. نادي الأمل. ${ending}`);
    assert(mentionsName(result[0].spokenText, "José"));
    assert(mentionsName(result[0].spokenText, "نادي الأمل"));
  }
});

test("speech uses expressive V3 and correct language codes without injecting instructions into spoken text", () => {
  for (const language of commentaryLanguages) {
    const body = broadcastSpeechRequest({ text: "¡Qué parada!", language, personality: "epic", delivery: "explosive shout" });
    assert.equal(body.language_code, language === "pt-BR" ? "pt" : language);
    assert.equal(body.model_id, "eleven_v3");
    assert.equal(body.text, "[excited] [shouts] ¡Qué parada!");
  }
});

test("every international voice has both native and English preview assets", async () => {
  const voices = Object.values(voiceCatalogue).filter(voice => voice.languages);
  assert.equal(voices.length, 3);
  for (const voice of voices) {
    assert.equal(voice.languages.length, 2);
    assert(voice.languages.includes("en"));
    for (const language of voice.languages) {
      assert(voice.previewUrls[language]);
      await access(path.resolve(root, "../matchday-ai/public", voice.previewUrls[language].split("?")[0]));
    }
  }
});

test("auditions cover every voice and language with distinct, varied, name-free football calls", async () => {
  const scripts = JSON.parse(await readFile(path.join(root, "assets/audio/voice-audition-scripts.json"), "utf8"));
  const expected = Object.entries(voiceCatalogue).flatMap(([voiceId, voice]) =>
    (voice.languages ?? ["en"]).map(language => ({
      voiceId, language, url: (voice.previewUrls?.[language] ?? voice.previewUrl),
    })),
  );
  assert.equal(scripts.length, expected.length);
  assert.equal(new Set(scripts.map(script => script.text)).size, scripts.length);
  for (const voice of expected) {
    const script = scripts.find(script => script.voiceId === voice.voiceId && script.language === voice.language);
    assert(script, `Missing ${voice.voiceId} / ${voice.language}`);
    assert.equal(voice.url.split("?")[0], `voice-previews/${script.file}.mp3`);
    assert(voice.url.includes("?v="), "Updated audio needs a fresh cache URL");
    assert(!/Mandy|Southall|Here comes the attack|What a huge moment/i.test(script.text));
    await access(path.resolve(root, "../matchday-ai/public", voice.url.split("?")[0]));
  }
  assert.deepEqual(new Set(scripts.map(script => script.moment)),
    new Set(["goal", "team-goal", "save", "tackle", "dribble", "assist"]));
  for (const language of ["es", "pt-BR", "ar"]) {
    assert(scripts.some(script => script.language === language && script.moment === "goal"));
  }
});
