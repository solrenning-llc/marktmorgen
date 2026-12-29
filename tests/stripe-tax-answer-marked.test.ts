/**
 * What was written before an answer came says that it came (#5567, #5568, #5847). Stripe answered on November 25, 2026
 * who pays the Stripe Tax fee on a creator's direct charge (SR5 in AGENTS.md), and the owner decided who bears the
 * processing fee on the VAT part (IV (j) and (k)). A passage kept as history carries a mark beside it; a comment in the
 * code says what the code does. The owner's own requests, quoted word for word, are left as they were and not read here.
 */
import { readFileSync } from "node:fs";
import { done, is, part } from "./check";

const paragraphs = (file: string) => readFileSync(file, "utf8").split(/\r?\n/);
/** The one line of `file` that starts with `start`, with the `after` lines below it. */
const passage = (file: string, start: string, after = 0): string => {
  const lines = paragraphs(file);
  const at = lines.flatMap((line, i) => (line.startsWith(start) ? [i] : []));
  return at.length === 1 ? lines.slice(at[0], at[0] + 1 + after).join("\n") : `${at.length} passages`;
};
const comment = (file: string): string => {
  const text = readFileSync(file, "utf8");
  return text.slice(0, text.indexOf("*/")).replace(/\n \* ?/g, " ");
};

part("History that says the question is unanswered also says when it was answered");
const DECISION = "docs/eu-uk-us-tax-collection-decision-2026-11-19.md";
for (const [file, start, after] of [
  ["docs/codex-queue.md", "- Quem paga o quê: o Stripe Tax e as faturas do Stripe", 0],
  ["docs/codex-queue.md", "   - Quem paga o quê, mostrado ao criador antes de ligar: a taxa do Stripe Tax", 0],
  [DECISION, "3. **Taxa do Stripe Tax.**", 0],
  [DECISION, "4. Continua sem resposta a pergunta de 20/10/2026", 0],
  ["docs/eu-vat-official-sources-2026-11-13.md", "- Leitura: numa cobrança direta numa conta Standard, a taxa do Stripe Tax", 0],
  ["docs/paid-themes-study.md", "fee on direct charges", 2],
  ["docs/codex-queue.md", "Diferenças incorporadas: endereço principalAtlas", 0],
  ["docs/codex-queue.md", "Proveniência vigente: conferida peloClaude em28/10/2026", 0],
  ["docs/codex-queue.md", "A condição inicial “na fila” no pedido literal acima é histórico de recebimento. Estado atual494[SR5]", 0],
  ["docs/stripe-route-comparison-2026-10-28.md", "**Recebimento:** [Stripe Brasil, preços]", 0],
  ["docs/opening-readiness-status-2026-11-11.md", "5. **Answer or obtain the Stripe Tax question**", 0],
  ["docs/paid-themes-study.md", "- Who pays Stripe's fee, dispute fees and Stripe Tax", 3],
] as const) {
  const said = passage(file, start, after);
  is(`${file}: "${start.trim().slice(0, 50)}"`, [/sem ?resposta|pendente|unanswered|Answer or obtain|Who pays/i.test(said), /respondeu em 25\/11\/2026|answered on November 25, 2026/.test(said)], [true, true]);
}

const third = passage(DECISION, "3. Há restrição a usar a taxa da plataforma");
is("whether Stripe Tax works out the platform's own tax is answered too, and the rest is still being asked", [third.includes("respondeu em 25/11/2026 que não calcula"), third.includes("A primeira continua em consulta")], [true, true]);
const asked = passage(DECISION, "**Pergunta enviada.**");
is("the four questions sent say which are answered", [asked.includes("A resposta está pendente"), asked.includes("respondeu em 25/11/2026 à pergunta 4 e à segunda parte da 3")], [true, true]);
const built = passage("docs/eu-vat-article-9a.md", "- **Built so far, called by nothing (13 Nov 2026).**");
is("what was built and called by nothing says what the checkouts reach now, and how the VAT is to be collected",
  [built.includes("still called by nothing"), built.includes("the cart now reach the decision"), built.includes("nothing calls the record, the refund or the quarterly figures yet"), built.includes("the owner decided on November 19, 2026 to collect this VAT through the platform's fee")],
  [true, true, true, true]);

part("The code's comments say what is decided and what the code does");
const cost = comment("lib/eu-vat-collection-cost.ts");
is("who bears the processing fee on the VAT is decided, not the owner's question",
  [cost.includes("owner's question"), cost.includes("OWNER-20261121-1529-ART9A-PENDING-DECISIONS"), cost.includes("worst case still counts it")], [false, true, true]);
is("the EU checkout is asked by the checkout routes", [comment("lib/eu-vat-checkout.ts").includes("nothing calls it yet"), readFileSync("lib/eu-vat-collect.ts", "utf8").includes("euCheckout({")], [false, true]);
is("so is the UK's", [comment("lib/uk-vat.ts").includes("nothing calls it yet"), readFileSync("lib/eu-vat-collect.ts", "utf8").includes("ukCheckout({")], [false, true]);
for (const [file, caller] of [["lib/eu-vat-evidence.ts", "lib/eu-vat-gate.ts"], ["lib/eu-vat-lines.ts", "lib/eu-vat-collect.ts"]] as const)
  is(`${file} says who calls it, and ${caller} does`, [/nothing calls it yet/i.test(comment(file)), readFileSync(caller, "utf8").includes(`from "@/${file.replace(".ts", "")}"`)], [false, true]);
const callers = (name: string) => ["lib/upsell.ts", "lib/eu-vat-collect.ts", ...["checkout", "tip", "pay-request", "paypal/checkout"].map((r) => `app/api/store/${r}/route.ts`)].filter((f) => readFileSync(f, "utf8").includes(`${name}(`));
is("lib/eu-vat-gate.ts says which of its two gates is asked, and by whom", [comment("lib/eu-vat-gate.ts").includes("Nothing calls euCheckoutGate yet. consumerGate, below"), callers("euCheckoutGate"), callers("consumerGate").length], [true, [], 6]);
const amount = comment("lib/eu-vat-amount.ts");
is("a product with no reduced rate is never collected on, which is not always a refusal", [amount.includes("refuses the sale until"), amount.includes("a free product or a live service goes on")], [false, true]);
is("the rate table's test does not call the table empty", readFileSync("tests/eu-vat-amount.test.ts", "utf8").includes("starts empty"), false);
done();
