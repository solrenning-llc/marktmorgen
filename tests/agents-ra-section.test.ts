/**
 * The RA section of AGENTS.md (an outside model's review called through the API, owner 4 December 2026): the rule
 * points at two request texts that a program fills in. What fails here:
 *   - a request text is renamed, removed or loses a marker the program fills, or the sentences that demand its closing
 *     lines (an example alone demands nothing), while the rule still points at it;
 *   - the limit notices are removed, or the rule lets a run cut by a ceiling, out of format or ended in CONFERIR count;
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
// The closing of each request: the sentences that demand it, and then the example. An example alone demands nothing.
const FULL_CLOSING = ["A resposta termina com três linhas de texto simples", 'A primeira é exatamente "VEREDITO: " seguido de READY, CHANGES ou CONFERIR',
  'A segunda é exatamente "ACHADOS: " seguido do número de achados deste PR', 'A terceira é exatamente "PREEXISTENTES: " seguido do número de problemas',
  "VEREDITO: CHANGES\nACHADOS: 2\nPREEXISTENTES: 0\n"];
const CONFERENCE_CLOSING = ["O veredito é READY só quando ABERTOS, INDEFINIDOS, NOVOS e FORA são zero, e CHANGES nos outros casos.",
  "Termine a resposta com exatamente cinco linhas, nesta ordem, cada uma só com a palavra, os dois-pontos e o valor",
  "VEREDITO: CHANGES\nABERTOS: 1\nINDEFINIDOS: 0\nNOVOS: 0\nFORA: 2\n"];
const demands = (text: string, closing: readonly string[]) => closing.every((piece) => text.includes(piece));
is("full review demands its three closing lines", demands(full, FULL_CLOSING), true);
is("conference demands the five closing lines of DC (g), in order", demands(conference, CONFERENCE_CLOSING), true);
for (const piece of FULL_CLOSING)
  is(`full review without "${piece.slice(0, 40).replace(/\n/g, " ")}..." is caught`, demands(full.replace(piece, ""), FULL_CLOSING), false);
for (const piece of CONFERENCE_CLOSING)
  is(`conference without "${piece.slice(0, 40).replace(/\n/g, " ")}..." is caught`, demands(conference.replace(piece, ""), CONFERENCE_CLOSING), false);
is("both are read-only requests with no network", [full, conference].map((text) => text.startsWith("Não acesse a internet")), [true, true]);

part("the limit notices, and what a run that did not finish is worth");
const NOTICES = "docs/outside-review-api-limit-notices.md";
const notices = readFileSync(NOTICES, "utf8");
is("RA links the limit notices", ra.includes(`[${NOTICES}](${NOTICES})`), true);
is("full review: a verdict for a review cut after a defect was found, and for one cut before any",
  [/===== REVISÃO COMPLETA =====\n[^\n]*Se você já achou um defeito deste PR, o veredito é CHANGES mesmo sem ter conferido tudo, e o que faltou conferir vai no item 4\./.test(notices),
   /===== REVISÃO COMPLETA =====\n[^\n]*você não achou defeito deste PR, o veredito é CONFERIR e você nomeia o que faltou\./.test(notices)], [true, true]);
is("conference: what was not decided is INDEFINIDO, and item 4 says what was not read",
  /===== CONFERÊNCIA =====\n[^\n]*O achado que você não conseguiu decidir fica INDEFINIDO, e você diz o que faltou\. No item 4, diga o que ficou sem ler por causa deste limite\./.test(notices), true);
is("a cut run, one out of format and a CONFERIR do not count, whatever the verdict",
  /Não contam como revisão nem como conferência, qualquer que seja o veredito: a execução cortada, a que saiu do formato e a revisão completa que termina em CONFERIR/.test(ra), true);
is("the findings of such a run still count as that reviewer's", /os achados que elas trouxerem continuam valendo como achados desse revisor \(ZA \(b\)\)/.test(ra), true);
is("a cut run and a CONFERIR can be repeated, and the repetition is published",
  /só se repete a que não trouxe resposta, a cortada \(com teto maior\), a que saiu do formato e a que terminou em CONFERIR \(depois de sanado o que impediu a leitura, ou com teto maior\), e a repetição também é publicada/.test(ra), true);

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
