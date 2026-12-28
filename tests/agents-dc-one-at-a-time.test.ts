/**
 * DC (m) of AGENTS.md (owner, 27 December 2026): in the review through the API by GPT-6.1 Terra and Gemini 4 Neon, one
 * reviewer at a time. Its opening and its items 1 to 5, which say who is called, when, and what is done when a provider
 * refuses, stand here whole, word for word: a condition taken out or changed fails, and so does an item added between
 * them. Also the places in (h), (i) and RA (f) that point at it. Reads the file as it is; no network.
 */
import { readFileSync } from "node:fs";
import { done, is, part } from "./check";

const agents = readFileSync("AGENTS.md", "utf8");

/** The section of that name. */
const section = (text: string, name: string) => { const start = text.indexOf(`\n## ${name} — `); return start < 0 ? "" : text.slice(start + 1, text.indexOf("\n## ", start + 1)); };
/** A letter of a section, up to the next one. */
const letter = (text: string, name: string) => text.match(new RegExp(`\\n\\(${name}\\) [\\s\\S]*?(?=\\n\\([a-z]\\) |\\n\\*\\*Estado|$)`))?.[0].trim() ?? "";

const OPENING = "(m) **Um revisor de cada vez, na revisão por API** (dono, 27/12/2026, às 19h07 Fortaleza: à pergunta \"Preparo a mudança da regra para o Terra revisar primeiro e o Gemini depois da correção?\", a resposta \"Sim, prepare a mudança, se for o tecnicamente mais correto e seguro e que mantenha a segurança e qualidade igual ou maior e o custo igual ou menor\"; recebida pelo Claude 2, sessão \"revisores\"). Vale para o PR cujas duas revisões exigidas são feitas por API pelo GPT-6.1 Terra e pelo Gemini 4 Neon; com o MiniMax M3.1 Flash no lugar de um deles (RA (b)), (h) e (i) seguem sem ela. Muda só a ordem em que os dois são chamados e o momento da resposta do autor em (h) e (i); a RA fica como está, salvo no último caso do item 4:";
const ITEMS: [string, string][] = [
  ["the first stage: Terra alone, and Gemini once Terra has nothing left to decide", "1. **Primeira etapa.** O GPT-6.1 Terra faz a revisão completa. O autor responde aos achados dele sem esperar o outro revisor, e só o Terra confere. O Gemini 4 Neon é chamado quando o Terra não tem mais nada a decidir no head atual: a revisão completa \"sem achados\" ou a conferência READY nesse head. Até ser chamado, ele não deve a conferência de (e)."],
  ["the second stage: Gemini reads the whole pull request, and Terra conferences first", "2. **Segunda etapa.** O Gemini faz a revisão completa do PR inteiro nesse mesmo head, com as correções da primeira etapa. Se ele apontar achado, o autor responde, e confere quem deve a conferência por (e), o Terra primeiro: o Gemini só é chamado para ela quando a do Terra é READY no head atual, ou quando o Terra não a deve, porque a resposta não mudou nenhum arquivo e o que ele já fez nesse head continua valendo. Se a do Terra for CHANGES, a do Gemini deixa de ser devida por aquela resposta, e o autor responde de novo sem esperá-lo. A conferência seguinte do Gemini vai do head revisado dele ao head atual, com todas as correções do meio, e a última resposta do autor traz de novo a resposta a cada achado dele que ainda não tem situação."],
  ["the limit, in each stage", "3. **Limite.** As 2 rodadas de (i) contam em cada etapa: no máximo 2 respostas do autor antes da revisão completa do Gemini e no máximo 2 depois dela. No fim de qualquer das duas, se sobrar achado ABERTO ou INDEFINIDO, vale o fechamento de (i); na primeira etapa, sem chamar o Gemini."],
  ["a refusal by the provider", ["4. **Recusa do fornecedor a uma execução com testes.** No PR que muda um script do Redis, vale só a RA (f). Nos outros:",
    "   - se a recusada é a revisão completa do Terra, o Gemini é chamado nesse mesmo head, antes de qualquer resposta do autor, e o PR segue a RA (f), (h) e (i), sem esta letra;",
    "   - se a recusada é outra e o outro revisor já tem, nesse head, a execução com testes que a RA (f) pede para a recusada contar sem testes, ou a deve (a conferência, com o mesmo head revisado), ela é feita, se faltar, sem esperar o READY do item 2, e vale a RA (f);",
    "   - se a recusada é outra e o outro revisor não tem nem deve essa execução, a recusada é publicada, não é pedida de novo sem testes, e o PR não espera: vale o fechamento de (i), e o PR novo segue (h) e (i) sem esta letra. Só neste caso esta letra muda a RA (f), e prevalece sobre ela por ser ordem posterior.",
    "",
    "   Uma recusa nunca vira READY nem dispensa a segunda revisão. A execução que não conta por outro motivo se repete como diz a RA (c), e por um revisor fora do ar o PR espera."].join("\n")],
  ["what does not change", "5. **O que não muda.** Continuam as duas revisões completas, de dois revisores de empresas diferentes, e as duas válidas no head exato que entra (j); os testes que cada um roda (RA (e) e (f)); a situação de cada achado, escrita por quem o apontou; e a proibição de entrar com defeito conhecido que o PR criou. O PR que já tinha a revisão completa dos dois quando esta letra entrou no main segue pela segunda etapa, e as respostas do autor já dadas contam no limite dela. A junção do main segue (h), feita pelos revisores já chamados."],
];
const POINTERS: [string, string, string, string][] = [
  ["(h) points at (m)", "DC", "h", "Na revisão por API pelo GPT-6.1 Terra e pelo Gemini 4 Neon, responde a um revisor de cada vez, como diz (m)."],
  ["(i) points at (m)", "DC", "i", "Quando vale (m), o limite conta em cada etapa dela."],
  ["RA (f) names the one case where a refusal closes the pull request", "RA", "f", "Fora disso, as duas não contam como as duas exigidas, e o PR espera, ou fecha no último caso do item 4 de DC (m)."],
];
/** The opening of (m) and its items, each whole. */
const parts = (text: string) => letter(section(text, "DC"), "m").split(/\n(?=\d\. )/).map((said) => said.trimEnd());

part("one reviewer at a time");
is("one letter (m) in DC", section(agents, "DC").split("\n(m) ").length, 2);
is("its opening: the owner's answer, the pair it holds for, and what it changes", parts(agents)[0], OPENING);
for (const [i, [name, said]] of ITEMS.entries()) is(name, parts(agents)[i + 1], said);
for (const [name, where, which, said] of POINTERS) is(name, letter(section(agents, where), which).includes(said), true);

part("a condition changed is missed");
/** The items of (m) that are not as they stand here, once from is to in the file. */
const changed = (from: string, to: string) => { const text = agents.replace(from, () => to); return text === agents ? "not in the file" : ITEMS.flatMap(([, said], i) => (parts(text)[i + 1] === said ? [] : [i + 1])); };
is("Gemini called after a CHANGES of Terra", changed("quando a do Terra é READY no head atual", "mesmo quando a do Terra é CHANGES no head atual"), [2]);
is("the refused review is Gemini's, not Terra's", changed("se a recusada é a revisão completa do Terra, o Gemini", "se a recusada é a revisão completa do Gemini, o Gemini"), [4]);
is("the cases of a refusal reach the scripts of Redis", changed("vale só a RA (f). Nos outros:", "vale a RA (f). Em todos:"), [4]);
is("a refused run closes the pull request though the other's run counts for it", changed("e o outro revisor não tem nem deve essa execução", "tenha ou não o outro revisor essa execução"), [4]);

done();
