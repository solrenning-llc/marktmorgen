**IDIOMA, antes de tudo (dono, 03/11/2026 00h11 Fortaleza):** toda frase que aparece na tela do dono, inclusive as frases curtas entre um comando e outro ("Vou rodar...", "Próxima unidade..."), os resumos, os status e as perguntas, é em português do Brasil, norma culta, sempre, do começo ao fim de cada vez. Inglês americano só no que vai para o site e para o cliente, nos nomes de código, commits, PRs e comentários no código. Regra completa: IDIOMA em AGENTS.md.

@AGENTS.md
@docs/cross-product-handoff.md

Este arquivo não repete as seções do AGENTS.md, incluído acima. As cópias que estavam aqui (SR5, TX/SV, MR e FX275) eram iguais às do AGENTS.md ou já cobertas por ele, e o texto delas continua no histórico do git. A tabela da SR5, que o item 494 [SR5] de docs/codex-queue.md pediu também neste arquivo, fica no AGENTS.md, e não aqui, por ordem do dono de 07/12/2026 de revisar as regras sem repeti-las. Decisões registradas depois em outros documentos prevalecem nos pontos em que forem mais novas; por exemplo, docs/stripe-platform-eligibility.md, que também guarda uma cópia da tabela da SR5, registra respostas do Stripe posteriores a ela.

Marktmorgen's prices and per-plan limits since the owner's decision of 18 October 2026, 11:21 ("preço: o que maximiza o meu lucro. limites: combinação que potencializa o que maximiza meu lucro + o que cliente percebe alto valor + não remover limites visíveis"): AGENTS.md, "Prices and limits per plan", and docs/value-presentation-2026-10-18.md.

A PROPOSAL, not in force (18 October 2026): entry prices with a smaller included amount and prepaid usage packs, each keeping 60% on its own, computed with the repository's own margin code: docs/pricing-usage-proposal-2026-10-18.md (`node scripts/pricing-usage-proposal.mjs`, held by tests/pricing-usage-proposal.test.ts). Nothing in it changes a price, a limit or a gate.
