/**
 * DC (m) of AGENTS.md (owner, 27 December 2026): in the review through the API, one reviewer at a time. What fails here:
 * the order loses either complete review, or the head both must stand on; it stops saying what a refusal is; the limit
 * of rounds goes from one of the two stages; or (h) and (i), which tell the author when to answer, stop pointing at it.
 * Reads the file as it is; no network.
 */
import { readFileSync } from "node:fs";
import { done, is, part } from "./check";

const agents = readFileSync("AGENTS.md", "utf8");
const start = agents.indexOf("\n## DC — ");
const dc = start < 0 ? "" : agents.slice(start + 1, agents.indexOf("\n## ", start + 1));
const letter = (name: string) => dc.match(new RegExp(`\\n\\(${name}\\) [\\s\\S]*?(?=\\n\\([a-z]\\) |\\n\\*\\*Estado|$)`))?.[0] ?? "";
const m = letter("m");

part("one reviewer at a time, with the owner's words");
is("one letter (m) in DC", dc.split("\n(m) ").length, 2);
is("the question and the owner's answer", m.includes('"Preparo a mudança da regra para o Terra revisar primeiro e o Gemini depois da correção?", a resposta "Sim, prepare a mudança, se for o tecnicamente mais correto e seguro e que mantenha a segurança e qualidade igual ou maior e o custo igual ou menor"'), true);

part("nothing of the review is waived");
is("two complete reviews, of two companies, both valid at the exact head", m.includes("Continuam as duas revisões completas, de dois revisores de empresas diferentes, e as duas válidas no head exato que entra (j)"), true);
is("the second reads the whole pull request, corrections included", m.includes("O Gemini faz a revisão completa do PR inteiro nesse mesmo head, com as correções da primeira etapa."), true);
is("a refusal is never READY and never waives the second", m.includes("Uma recusa nunca vira READY nem dispensa a segunda revisão."), true);
is("no known defect of its own gets in", m.includes("a proibição de entrar com defeito conhecido que o PR criou"), true);

part("the limit of rounds, and where the author reads of it");
is("two answers in each stage", m.includes("no máximo 2 respostas do autor antes da revisão completa do Gemini e no máximo 2 depois dela"), true);
is("(h) points at (m)", letter("h").includes("responde a um revisor de cada vez, como diz (m)"), true);
is("(i) points at (m)", letter("i").includes("o limite conta em cada etapa de (m)"), true);

done();
