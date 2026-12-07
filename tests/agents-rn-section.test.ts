/**
 * The RN section of AGENTS.md (what every message to the owner carries, owner 7 December 2026). What fails here:
 *   - the section loses the owner's words of 12h40, or one of the lines he asked for in every message: what it is, the
 *     proposal, the question, what it is for, the goal, the time, the cost, whether more money is needed, where the
 *     danger is and where it is not, whether it is concretely the technically most correct, and whether it is the
 *     cheapest that keeps the quality;
 *   - those lines lose their reach (every question, proposal and statement, the report of what the agent is doing
 *     included) or their precedence over the narrower list before them;
 *   - the two lines of the section's start (the recommendation and the business view) are dropped.
 * Reads the file as it is; no network.
 */
import { readFileSync } from "node:fs";
import { done, is, part } from "./check";

const agents = readFileSync("AGENTS.md", "utf8");
const start = agents.indexOf("\n## RN — ");
const end = agents.indexOf("\n## ", start + 1);
const rn = start < 0 ? "" : agents.slice(start, end < 0 ? undefined : end);

part("RN: the section");
is("it exists once", agents.split("\n## RN — ").length, 2);
is("it keeps the recommendation and the business view",
  [rn.includes("1. **Minha recomendação:**"), rn.includes("2. **O melhor do ponto de vista empresarial:**")], [true, true]);

part("RN: the owner's request of 07/12/2026, 12h40");
is("it quotes the owner's words, with the extra money and the danger",
  [rn.includes("por volta das 12h40 (Fortaleza)"), rn.includes("O custo e SE PRECISA COLOCAR DINHEIRO A MAIS.."),
   rn.includes("Onde tem perigo (e qual é o perigo) e onde não tem perigo.")], [true, true, true]);
const reachText = "toda pergunta, proposta e afirmação feita ao dono, inclusive o relato do que o agente está fazendo, traz todas estas linhas, cada uma escrita por extenso, além das duas do começo desta seção:";
const hasReach = (text: string) => text.includes(reachText);
is("it reaches every question, proposal and statement, the report of what the agent is doing included", hasReach(rn), true);
const lines = ["- **o que é**;", "- **a proposta**, dita pelo nome, ou que não há proposta;", "- **a pergunta**, ou que não há pergunta;",
  "- **para que serve** e **o objetivo**;", "- **o tempo:** quanto demora;",
  "- **o custo** e **se precisa colocar dinheiro a mais**, sim ou não;", "- **onde há perigo e qual é**, e **onde não há**;",
  "- **se é, concretamente, na realidade, o tecnicamente mais correto**, sim ou não;",
  "- **se é o mais barato que mantém a qualidade igual ou maior**, sim ou não."];
is("every line he asked for is there", lines.map((l) => rn.includes(l)), lines.map(() => true));
// The control runs the same check on synthetic variants of the sentence alone, never on the section, so a second
// quote of the sentence elsewhere in the section cannot change it.
const variants: [string, string][] = [
  ['without "cada uma escrita por extenso"', reachText.replace(", cada uma escrita por extenso", "")],
  ['without "além das duas do começo desta seção"', reachText.replace(", além das duas do começo desta seção", "")],
  ["without both", reachText.replace(", cada uma escrita por extenso, além das duas do começo desta seção", "")],
  ["an empty text, the whole sentence taken out", ""],
];
is("a control: the same check fails on the sentence " + variants.map(([name]) => name).join(", on the sentence ").replace("on the sentence an empty", "and on an empty"),
  variants.map(([, text]) => hasReach(text)), variants.map(() => false));
is("it prevails over the narrower list before it",
  rn.includes("Onde divergir da lista, vale este pedido, que é posterior (Pedidos repetidos, passo 3 (b))."), true);
is("it ends with the standard sentence", rn.trim().endsWith("Esta regra não muda nenhum preço, limite, comissão, trava, flag ou proibição deste arquivo."), true);

done();
