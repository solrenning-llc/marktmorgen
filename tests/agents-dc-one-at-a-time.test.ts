/**
 * DC (m) of AGENTS.md (owner, 27 December 2026): in the review through the API by GPT-6.1 Terra and Gemini 4 Neon, one
 * reviewer at a time. What fails here: the order turns round, or the second is called before the first has nothing left
 * to decide; the rule loses either complete review, or the head both must stand on; it stops saying what is done when a
 * provider refuses; the limit of rounds goes from one of the two stages; or (h) and (i) stop pointing at it.
 * Each of these is also tried here on a copy of the rule with that passage changed. Reads the file as it is; no network.
 */
import { readFileSync } from "node:fs";
import { done, is, part } from "./check";

const agents = readFileSync("AGENTS.md", "utf8");

/** The section of that name, "" when there is none. */
const section = (text: string, name: string) => { const start = text.indexOf(`\n## ${name} — `); return start < 0 ? "" : text.slice(start + 1, text.indexOf("\n## ", start + 1)); };
/** A letter of a section, up to the next one. */
const letter = (text: string, name: string) => text.match(new RegExp(`\\n\\(${name}\\) [\\s\\S]*?(?=\\n\\([a-z]\\) |\\n\\*\\*Estado|$)`))?.[0] ?? "";
/** A numbered item of (m), up to the end of its line. */
const item = (m: string, n: number) => m.match(new RegExp(`\\n${n}\\. [^\\n]*`))?.[0] ?? "";

/** What each check needs, where it is read, and the passages that must stand there word for word. */
const RULES: [string, (text: string) => string, string[]][] = [
  ["the question and the owner's answer", (text) => letter(section(text, "DC"), "m"), ['à pergunta "Preparo a mudança da regra para o Terra revisar primeiro e o Gemini depois da correção?", a resposta "Sim, prepare a mudança, se for o tecnicamente mais correto e seguro e que mantenha a segurança e qualidade igual ou maior e o custo igual ou menor"']],
  ["the pair it holds for", (text) => letter(section(text, "DC"), "m"), ["feitas por API pelo GPT-6.1 Terra e pelo Gemini 4 Neon; com o MiniMax M3.1 Flash no lugar de um deles (RA (b)), (h) e (i) seguem sem ela"]],
  ["the first stage: Terra alone, and Gemini once Terra has nothing left to decide", (text) => item(letter(section(text, "DC"), "m"), 1), ["O GPT-6.1 Terra faz a revisão completa. O autor responde aos achados dele sem esperar o outro revisor, e só o Terra confere.",
    'O Gemini 4 Neon é chamado quando o Terra não tem mais nada a decidir no head atual: a revisão completa "sem achados" ou a conferência READY nesse head.']],
  ["the second stage: Gemini reads the whole pull request, corrections included", (text) => item(letter(section(text, "DC"), "m"), 2), ["O Gemini faz a revisão completa do PR inteiro nesse mesmo head, com as correções da primeira etapa."]],
  ["its conferences: Terra first, and Gemini after its READY or when it owes none", (text) => item(letter(section(text, "DC"), "m"), 2), ["confere quem deve a conferência por (e), o Terra primeiro: o Gemini só é chamado para ela quando a do Terra é READY no head atual, ou quando o Terra não a deve, porque a resposta não mudou nenhum arquivo"]],
  ["the limit, in each stage", (text) => item(letter(section(text, "DC"), "m"), 3), ["no máximo 2 respostas do autor antes da revisão completa do Gemini e no máximo 2 depois dela"]],
  ["only the order and the moment of the answer change", (text) => letter(section(text, "DC"), "m"), ["Muda só a ordem em que os dois são chamados e o momento da resposta do autor em (h) e (i); a RA fica como está:"]],
  ["a refusal follows RA (f) as it stands", (text) => item(letter(section(text, "DC"), "m"), 4), ["vale a RA (f), sem mudança, também no que ela pede da execução com testes do outro revisor e no PR que muda um script do Redis."]],
  ["the first complete review refused: the other is called at that head before any answer", (text) => item(letter(section(text, "DC"), "m"), 4), ["o Gemini é chamado nesse mesmo head, antes de qualquer resposta do autor, e o PR segue (h) e (i) sem esta letra."]],
  ["any other refused: the pull request is closed, unless the other has the run with tests", (text) => item(letter(section(text, "DC"), "m"), 4), ["Em qualquer outra execução recusada, enquanto o PR segue esta letra, se o outro não tem, nesse head, a execução com testes que a RA (f) pede, vale o fechamento de (i), e o PR novo segue (h) e (i) sem esta letra."]],
  ["a refusal is never READY and never waives the second", (text) => item(letter(section(text, "DC"), "m"), 4), ["Uma recusa nunca vira READY nem dispensa a segunda revisão."]],
  ["two complete reviews, of two companies, both valid at the exact head", (text) => item(letter(section(text, "DC"), "m"), 5), ["Continuam as duas revisões completas, de dois revisores de empresas diferentes, e as duas válidas no head exato que entra (j)"]],
  ["no known defect of its own gets in", (text) => item(letter(section(text, "DC"), "m"), 5), ["a proibição de entrar com defeito conhecido que o PR criou"]],
  ["(h) points at (m)", (text) => letter(section(text, "DC"), "h"), ["Na revisão por API pelo GPT-6.1 Terra e pelo Gemini 4 Neon, responde a um revisor de cada vez, como diz (m)."]],
  ["(i) points at (m)", (text) => letter(section(text, "DC"), "i"), ["Quando vale (m), o limite conta em cada etapa dela."]],
];
const missing = (text: string) => RULES.filter(([, where, words]) => !words.every((said) => where(text).includes(said))).map(([name]) => name);

part("one reviewer at a time");
is("one letter (m) in DC", section(agents, "DC").split("\n(m) ").length, 2);
for (const [name, where, words] of RULES) is(name, words.filter((said) => !where(agents).includes(said)), []);

part("each of them is missed when its words change");
for (const [name, , words] of RULES) for (const [i, said] of words.entries())
  is(`${name}${words.length > 1 ? `, ${i + 1}` : ""}: taken away`, missing(agents.replaceAll(said, "")), [name]);
const m = letter(section(agents, "DC"), "m");
const turned = m.replaceAll("Terra", "#").replaceAll("Gemini", "Terra").replaceAll("#", "Gemini");
is("the two reviewers in each other's place: both stages are missed", ["the first stage", "the second stage", "its conferences"].map((stage) => missing(agents.replace(m, () => turned)).some((name) => name.startsWith(stage))), [true, true, true]);
const early = m.replace("quando a do Terra é READY no head atual", "mesmo quando a do Terra é CHANGES no head atual");
is("Gemini called after a CHANGES of Terra: missed", [early !== m, missing(agents.replace(m, () => early))], [true, ["its conferences: Terra first, and Gemini after its READY or when it owes none"]]);

done();
