/**
 * The RN section of AGENTS.md (what every message to the owner carries, owner 7 December 2026). What fails here:
 *   - the section loses any word of the owner's request of 12h40, or one of the lines he asked for in every message:
 *     what it is, the proposal, the question, what it is for, the goal, the time, the cost, whether more money is
 *     needed, where the danger is and where it is not, whether it is concretely the technically most correct, and
 *     whether it is the cheapest that keeps the quality;
 *   - those lines lose their reach (every question, proposal and statement, the report of what the agent is doing
 *     included), stop following the sentence that gives it, or lose their precedence over the narrower list before
 *     them; a quote of that sentence kept elsewhere as history neither stands for the rule nor breaks the check;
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
const ownerWords = "Sempre diga se concretamente, na realidade ,se é o tecnicamente mais correto. eu já disse isso antes. Por favor, não tenha o hábito de frequentemente deixar de fazer as confirmações que peço. Também dizer se é o mais barato que mantém a qualidade igual ou maior. A duração, quanto tempo demora. O custo e SE PRECISA COLOCAR DINHEIRO A MAIS.. Onde tem perigo (e qual é o perigo) e onde não tem perigo. Dizer o que é, dizer qual é a proposta, qual é a pergunta, para que serve, qual é o objetivo";
is("it quotes the owner's words of 12h40 whole", [rn.includes("por volta das 12h40 (Fortaleza)"), rn.includes(`"${ownerWords}"`)], [true, true]);
const reachText = "toda pergunta, proposta e afirmação feita ao dono, inclusive o relato do que o agente está fazendo, traz todas estas linhas, cada uma escrita por extenso, além das duas do começo desta seção:";
const lines = ["- **o que é**;", "- **a proposta**, dita pelo nome, ou que não há proposta;", "- **a pergunta**, ou que não há pergunta;",
  "- **para que serve** e **o objetivo**;", "- **o tempo:** quanto demora;",
  "- **o custo** e **se precisa colocar dinheiro a mais**, sim ou não;", "- **onde há perigo e qual é**, e **onde não há**;",
  "- **se é, concretamente, na realidade, o tecnicamente mais correto**, sim ou não;",
  "- **se é o mais barato que mantém a qualidade igual ou maior**, sim ou não."];
// The rule in force is the reach sentence followed at once by the list: a quote of the sentence elsewhere (history)
// is not followed by the list, so it neither passes for the rule nor breaks the check.
const block = [reachText, ...lines].join("\n");
const hasRule = (text: string) => text.includes(block);
is("it reaches every question, proposal and statement, the report of what the agent is doing included, with every line he asked for",
  hasRule(rn), true);
const cut = (piece: string) => block.replace(piece, "");
const variants: [string, string][] = [
  ['the sentence without "cada uma escrita por extenso"', cut(", cada uma escrita por extenso")],
  ['the sentence without "além das duas do começo desta seção"', cut(", além das duas do começo desta seção")],
  ["the sentence without the reach", cut("inclusive o relato do que o agente está fazendo, ")],
  ["the list without the extra money", cut(" e **se precisa colocar dinheiro a mais**")],
  ["the list without its last line", cut("\n" + lines[lines.length - 1])],
  ['a weakened rule kept beside a whole historical quote of the sentence', `Histórico: "${reachText}"\n\n` + cut(", cada uma escrita por extenso")],
  ["an empty text", ""],
];
is("a control: the same check fails on " + variants.map(([name]) => name).join("; on "),
  variants.map(([, text]) => hasRule(text)), variants.map(() => false));
is("it prevails over the narrower list before it",
  rn.includes("Onde divergir da lista, vale este pedido, que é posterior (Pedidos repetidos, passo 3 (b))."), true);
is("it ends with the standard sentence", rn.trim().endsWith("Esta regra não muda nenhum preço, limite, comissão, trava, flag ou proibição deste arquivo."), true);

done();
