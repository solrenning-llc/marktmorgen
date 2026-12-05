/**
 * The RA section of AGENTS.md (an outside model's review called through the API, owner 4 December 2026): the rule
 * points at two request texts that a program fills in. What fails here:
 *   - a request text is renamed, removed or loses a marker the program fills, or the sentences that demand its closing
 *     lines (an example alone demands nothing), while the rule still points at it;
 *   - the limit notices are removed, or the rule lets a run cut by a ceiling, out of format or ended in CONFERIR count;
 *   - a request text or the notices change by a single character without the SHA-256 kept here changing with them;
 *   - the section loses the owner's words, one of the three measured reviewers, the rule that every run is published,
 *     or the plain statement of what was not measured and of what the author running the program does not prove.
 * Reads the files as they are; no network.
 */
import { createHash } from "node:crypto";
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
is("conference: what was not decided is INDEFINIDO, an unfinished Parte B is never READY, and item 4 says what was not read",
  /===== CONFERÊNCIA =====\n[^\n]*O achado que você não conseguiu decidir fica INDEFINIDO, e você diz o que faltou\. Se a Parte B ficou sem terminar, ela conta 1 em INDEFINIDOS, e você diz na Parte B o que faltou: o veredito não é READY\. No item 4, diga o que ficou sem ler por causa deste limite\./.test(notices), true);
is("the conference request itself says an unfinished Parte B counts in INDEFINIDOS and is never READY",
  [conference.includes("Se a Parte B ficou sem terminar, por causa desse limite ou de um arquivo que você não conseguiu ler, ela conta 1 em INDEFINIDOS, e você diz na Parte B o que faltou: uma conferência com a Parte B sem terminar nunca é READY."),
   conference.includes("INDEFINIDOS, com a situação INDEFINIDO, mais 1 se a Parte B ficou sem terminar;")], [true, true]);
is("the full-review request gives a verdict to a defect found with something left unchecked",
  full.includes("Se você achou um defeito deste PR e algo verificável que o diff toca ficou sem conferir (um arquivo ou trecho que você não conseguiu ler, ou o limite de leitura), o veredito também é CHANGES, e o item 4 diz o que faltou."), true);
is("a run that was cut, is out of format or says something was left unchecked does not count, whatever the verdict",
  /Não contam como revisão nem como conferência, qualquer que seja o veredito: a execução cortada; a que saiu do formato; e a que diz que algo ficou sem conferir, isto é, a revisão completa que termina em CONFERIR, ou em CHANGES com algo que o diff toca ainda sem conferir, e a conferência com a Parte B sem terminar\./.test(ra), true);
is("the findings of such a run still count as that reviewer's", /Os achados que elas trouxerem continuam valendo como achados desse revisor \(ZA \(b\)\)/.test(ra), true);
is("such a run can be repeated, and the repetition is published",
  /só se repete a que não trouxe resposta, a cortada \(com teto maior\), a que saiu do formato e a que disse que algo ficou sem conferir \(depois de sanado o que impediu a leitura, ou com teto maior\), e a repetição também é publicada/.test(ra), true);
is("RA says why an unfinished Parte B counts in INDEFINIDOS, beside the findings DC (g) speaks of",
  /mandam contar 1 em `INDEFINIDOS:` quando a Parte B fica sem terminar, além dos achados da Parte A de que fala a DC \(g\), para que essa resposta nunca seja READY/.test(ra), true);

part("the three texts are held whole: no sentence can leave or change unseen");
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const PINS: ReadonlyArray<readonly [string, string, string]> = [
  [FULL, full, "c904d507697813a455cac275e3caed8c028dff73f37928c85a893ae74997720e"],
  [CONFERENCE, conference, "250b484503d5611d909f0cd3f20c33cc6d2462173e237cf25a1066fd56c33e4e"],
  [NOTICES, notices, "6894d293794effb0fed8f04f9d6678fff6ec190c621570862ce507515557e25b"],
];
for (const [path, text, pin] of PINS) is(`${path} is the text reviewed with this test`, sha256(text), pin);
const SAME_VERDICT = "(só a palavra, a mesma do item 1)";
is("a request that loses a sentence no other check names is caught by its SHA-256",
  [full.includes(SAME_VERDICT), sha256(full.replace(SAME_VERDICT, "")) === PINS[0][2]], [true, false]);
is("RA says the texts are held by their SHA-256 here, and that changing one goes in a PR",
  /O texto de cada pedido e o dos avisos de limite é fixado inteiro, pelo SHA-256, em `tests\/agents-ra-section\.test\.ts`: mudar um deles é mudar a ferramenta de revisão, vai em PR/.test(ra), true);
is("the state says how the request texts differ from the measured ones",
  /Os textos dos dois pedidos são os medidos em 04\/12\/2026 mais três frases sobre a revisão que fica sem terminar/.test(ra), true);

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
