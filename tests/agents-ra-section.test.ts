/**
 * The RA section of AGENTS.md (an outside model's review called through the API, owner 4 December 2026): the rule
 * points at two request texts that a program fills in. What fails here:
 *   - a request text is renamed, removed or loses a marker the program fills, or its closing lines, while the rule
 *     still points at it;
 *   - the section loses the owner's words, one of the three measured reviewers, the rule that every run is published,
 *     or the plain statement of what was not measured and of what the author running the program does not prove.
 * Reads the files as they are; no network.
 */
import { readFileSync } from "node:fs";
import { done, is, part } from "./check";

const agents = readFileSync("AGENTS.md", "utf8");
const start = agents.indexOf("\n## RA — ");
const end = agents.indexOf("\n## ", start + 1);
const ra = start < 0 ? "" : agents.slice(start + 1, end < 0 ? undefined : end);
const FULL = "docs/outside-review-api-full-request.md";
const CONFERENCE = "docs/outside-review-api-conference-request.md";

part("one RA section, with the owner's words");
is("one RA section", agents.split("\n## RA — ").length, 2);
for (const words of [
  "o senhor autoriza que esta sessão rode os revisores pela API nos PRs dela, publicando toda execução, até o servidor existir?",
  "Abro o PR da primeira fatia da regra geral?",
]) is(`quotes the question: ${words.slice(0, 40)}...`, ra.includes(`"${words}"`), true);
is("DC points at RA", /\n## DC — [^\n]*\n\n> \*\*Atualização RA, 05\/12\/2026:\*\*/.test(agents), true);

part("the two request texts the rule points at");
is("RA links both", [FULL, CONFERENCE].map((path) => ra.includes(`[${path}](${path})`)), [true, true]);
const full = readFileSync(FULL, "utf8");
const conference = readFileSync(CONFERENCE, "utf8");
is("full review: every marker the program fills",
  ["{{PR}}", "{{COMMIT}}", "{{BASE}}", "{{ROUNDS}}", "{{DIFF}}"].filter((marker) => !full.includes(marker)), []);
is("conference: every marker the program fills",
  ["@@PR@@", "@@HEAD_REVISADO@@", "@@HEAD@@", "@@BASE@@", "@@ROUNDS@@", "@@REVISOES@@", "@@RESPOSTA@@", "@@PRDIFF@@", "@@FIXDIFF@@"]
    .filter((marker) => !conference.includes(marker)), []);
is("full review closes with its three lines", full.includes("VEREDITO: CHANGES\nACHADOS: 2\nPREEXISTENTES: 0\n"), true);
is("conference closes with the five lines of DC (g), in order",
  conference.includes("VEREDITO: CHANGES\nABERTOS: 1\nINDEFINIDOS: 0\nNOVOS: 0\nFORA: 2\n"), true);
is("both are read-only requests with no network", [full, conference].map((text) => text.startsWith("Não acesse a internet")), [true, true]);

part("who reviews, and what is published");
for (const reviewer of ["GPT-6.1 Terra (OpenAI)", "Gemini 4 Neon (Google)", "MiniMax M3.1 Flash (MiniMax)"])
  is(`names ${reviewer}`, ra.includes(reviewer), true);
is("one of the two required reviews is always the GPT-6.1 Terra", /uma é do GPT-6\.1 Terra e a outra é do MiniMax M3\.1 Flash, o mais barato, ou do Gemini 4 Neon/.test(ra), true);
is("the same model through the Codex counts once", /são o mesmo revisor \(DC, "Quatro termos"\) e contam uma vez só/.test(ra), true);
is("a new model counts only after a test with the answer written first", /só passa a contar depois de um teste com a resposta certa escrita antes de rodar/.test(ra), true);
is("every run is published, and none is repeated to change the result",
  [/Toda execução é publicada no PR, na ordem em que foi feita/.test(ra), /Nenhuma execução é repetida para trocar o resultado/.test(ra)], [true, true]);
is("each run has a cost and turn ceiling", /tem teto de custo e de turnos em cada execução; sem teto, não roda/.test(ra), true);
is("the reviewer's text whole, then the run record with the hashes and the call ids",
  [/o texto do revisor inteiro, sem nenhuma palavra mudada/.test(ra), /o SHA-256 do pedido enviado, o da resposta e o do programa, os identificadores das chamadas na API/.test(ra)], [true, true]);

part("what it does not change, and what it does not prove");
is("where a read-only review counts stays with DC", /Não muda em que PR a revisão só em leitura conta nem como os testes ficam provados/.test(ra), true);
is("the focal review through the API does not count yet", /A revisão focal de RV \(a\) por API ainda não foi medida e não conta por este caminho/.test(ra), true);
is("run by the author, the program is not an independent check", /não é verificação independente de quem o roda/.test(ra), true);
is("no agent touches the key", /Nenhum agente lê, copia ou escreve o valor da chave da API/.test(ra), true);
is("the state says the program is not in the repository and the server does not exist",
  [/O programa ainda não está no repositório/.test(ra), /O servidor não existe/.test(ra)], [true, true]);
is("it ends with the standard sentence", ra.trim().endsWith("Esta regra não muda nenhum preço, limite, comissão, trava, flag ou proibição deste arquivo."), true);

done();
