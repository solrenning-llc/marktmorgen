/**
 * The RN section of AGENTS.md (what every message to the owner carries, owner 7 December 2026). The whole section is
 * pinned by its SHA-256, as the RA test pins the request texts: any change to it, a word, a line break, a quote kept
 * as history or a list in another format, fails here until the SHA-256 kept below changes in the same PR, where the
 * review sees the new text. A search for pieces of the text could always be passed by a copy in some other format
 * (#5547 and #5548 were closed for that), so the pin is the guarantee; the checks after it only say what is missing
 * when the pin fails:
 *   - the owner's words of 12h40, whole;
 *   - the sentence that gives the reach (every question, proposal and statement, the report of what the agent is
 *     doing included), followed by every line he asked for: what it is, the proposal, the question, what it is for,
 *     the goal, the time, the cost and whether more money is needed, where the danger is and where it is not, whether
 *     it is concretely the technically most correct, and whether it is the cheapest that keeps the quality;
 *   - its precedence over the narrower list before it, the two lines of the section's start and the closing sentence.
 *   - the later requests of 06 and 07/12/2026: whether the agent waits on the owner, the business line said as
 *     whether the recommendation is or is not the best, and dates and hours in Fortaleza time, said as such.
 * Reads the file as it is; no network.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { done, is, part } from "./check";

const agents = readFileSync("AGENTS.md", "utf8");
const start = agents.indexOf("\n## RN — ");
const end = agents.indexOf("\n## ", start + 1);
const rn = start < 0 ? "" : agents.slice(start, end < 0 ? undefined : end);

part("RN: the section, pinned");
is("it exists once", agents.split("\n## RN — ").length, 2);
is("its SHA-256 is the one kept here (a change to the section changes this line in the same PR)",
  createHash("sha256").update(rn).digest("hex"), "db6b545eaf341713e8806621320638ba45f263f9f22cf0caadb4b4e7efb24503");

part("RN: what the pin holds, said one by one");
is("the recommendation and the business view",
  [rn.includes("1. **Minha recomendação:**"), rn.includes("2. **O melhor do ponto de vista empresarial:**")], [true, true]);
const ownerWords = "Sempre diga se concretamente, na realidade ,se é o tecnicamente mais correto. eu já disse isso antes. Por favor, não tenha o hábito de frequentemente deixar de fazer as confirmações que peço. Também dizer se é o mais barato que mantém a qualidade igual ou maior. A duração, quanto tempo demora. O custo e SE PRECISA COLOCAR DINHEIRO A MAIS.. Onde tem perigo (e qual é o perigo) e onde não tem perigo. Dizer o que é, dizer qual é a proposta, qual é a pergunta, para que serve, qual é o objetivo";
is("the owner's words of 12h40, whole", [rn.includes("por volta das 12h40 (Fortaleza)"), rn.includes(`"${ownerWords}"`)], [true, true]);
const block = [
  "toda pergunta, proposta e afirmação feita ao dono, inclusive o relato do que o agente está fazendo, traz todas estas linhas, cada uma escrita por extenso, além das duas do começo desta seção:",
  "- **o que é**;", "- **a proposta**, dita pelo nome, ou que não há proposta;", "- **a pergunta**, ou que não há pergunta;",
  "- **para que serve** e **o objetivo**;", "- **o tempo:** quanto demora;",
  "- **o custo** e **se precisa colocar dinheiro a mais**, sim ou não;", "- **onde há perigo e qual é**, e **onde não há**;",
  "- **se é, concretamente, na realidade, o tecnicamente mais correto**, sim ou não;",
  "- **se é o mais barato que mantém a qualidade igual ou maior**, sim ou não.",
].join("\n");
is("the reach, followed by every line he asked for", rn.includes(block), true);
is("the precedence over the narrower list before it",
  rn.includes("Onde divergir da lista, vale este pedido, que é posterior (Pedidos repetidos, passo 3 (b))."), true);
is("the later requests: waiting on the owner, the business line said as yes or no, and Fortaleza time",
  [rn.includes("\"Sempre diga EXPRESSAMENTE se está esperando uma resposta ou autorização minha\""),
   rn.includes("\"eu já disse antes. nao use 'o mesmo'. fala claramente se é ou nao o melhor\""),
   rn.includes("\"Hoje é 07/12/2026. Sempre fale comigo no horário de fortaleza.\""),
   rn.includes("cada hora dada ao dono traz ao lado \"(horário de Fortaleza)\"")], [true, true, true, true]);
is("the closing sentence", rn.trim().endsWith("Esta regra não muda nenhum preço, limite, comissão, trava, flag ou proibição deste arquivo."), true);

done();
