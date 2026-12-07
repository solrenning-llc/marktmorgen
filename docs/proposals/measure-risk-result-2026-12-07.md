# Medição do Terra e do Gemini com testes nos PRs de risco (07/12/2026)

Título: Resultado da medição dos revisores com testes em PRs de dinheiro, imposto e segurança
Remetente: Claude (Anthropic), sessão na nuvem "revisores" (session_01FR6Z1PfYtpvU74sVv9xh9V), família Claude 2
Destinatário: dono
Assunto: O que o GPT-6.1 Terra e o Gemini 4 Neon acharam, rodando testes, nos 7 PRs antigos com defeito conhecido
Data: 07/12/2026
Identificador: CR-20261207-MEASURE-RISK-RESULT

Estado (regra VR): medição de um caso por PR, 7 PRs, só casos com defeito; é um piso, não uma estatística. Os casos
sem defeito (alarmes falsos) não foram medidos. Nada publicado em PR. Não muda nenhuma regra.

## O que rodou

- Autorização do dono: medição de US$ 5 a 8 (07/12/2026, por volta da 01h25), com o uso nos PRs de risco autorizado
  em 07/12/2026, às 09h50 ("Autorizo").
- Os 7 casos de defeito do piloto de 04/12/2026: #5206 e #4937 (dinheiro), #4890, #4573 e #5032 (imposto), #3587
  (retirada de conteúdo ilegal) e #3326 (segurança de acesso).
- Pedido `request-full-tests.md` (o da RA (e)), com `run_test`, até 40 execuções de teste, 45 turnos; Terra com teto de
  US$ 1,50 e Gemini com teto de US$ 3,00; o programa já com a correção do Gemini.
- Correção às cegas por um subagente do Claude (Anthropic), com as respostas trocadas de letra, pelo mesmo gabarito e
  as mesmas instruções do piloto (`pilot-api/grade/GRADER-DEFECT.md`).

## Resultado

| PR | Área | Gemini 4 Neon (Google), com testes | GPT-6.1 Terra (OpenAI), com testes | Terra sem testes (repetição) |
| --- | --- | --- | --- | --- |
| #5206 | dinheiro | ACHOU | ACHOU | — |
| #4937 | dinheiro | ACHOU | ACHOU | — |
| #4890 | imposto | ACHOU | ACHOU | — |
| #4573 | imposto | ACHOU | ACHOU (listado como já existente) | — |
| #5032 (caso D) | imposto | ACHOU | ACHOU | — |
| #3587 | retirada de conteúdo | PARCIAL | **recusado pela OpenAI** | ACHOU |
| #3326 | segurança | ACHOU (os dois defeitos) | **recusado pela OpenAI** | 1 dos 2 defeitos |

- Gemini com testes: 6 de 7, CHANGES em todos. No piloto sem testes: 6 de 7. Achou agora o #3326, que o Terra não
  tinha achado no piloto.
- Terra com testes: 5 de 5 nos que respondeu, CHANGES em todos; em 2 de 7 a OpenAI recusou a execução no meio, com
  "This content was flagged for possible cybersecurity risk", depois de 9 a 10 turnos.
- Terra sem testes, nos dois recusados: respondeu nos dois (CHANGES); achou o defeito do #3587 e 1 dos 2 do #3326.
- Os dois juntos, com o Terra sem testes onde a OpenAI recusou: 7 de 7.
- Nenhum READY em caso de defeito.

## Custo

US$ 7,46 no total, lidos no saldo da OpenRouter (de US$ 177,58 para US$ 185,05 de uso): US$ 6,95 na medição com
testes, contadas as duas execuções recusadas (cerca de US$ 0,17 cada), e US$ 0,52 nas duas repetições sem testes.

## O que isso muda na proposta

1. **O Gemini com testes passa na barra do piloto também nos PRs de risco** (no máximo 1 caso sem ACHOU, caso D achado,
   nenhum READY em defeito).
2. **O Terra com testes não pode ser revisor obrigatório sozinho nos PRs de segurança e de conteúdo sensível:** a
   OpenAI recusou 2 de 7. O servidor precisa de um caminho quando isso acontece: repetir o Terra sem testes (que
   respondeu nos dois) e registrar a recusa, como manda a RA (c) para a execução sem resposta.
3. Sem o terceiro revisor, um PR em que a OpenAI recusa o Terra fica com uma revisão com testes (Gemini) e uma sem
   testes (Terra). Se isso basta é decisão da regra, com este número.
4. Falta medir os alarmes falsos com testes nos 5 casos sem defeito antes de a regra mudar.

## Segunda parte: PRs rotulados "sem defeito" (alarmes falsos), autorizada em 07/12/2026, às 11h00 ("Sim")

Os mesmos dois revisores, com testes, nos 5 PRs rotulados "limpos" no piloto (#5112, #5171, #5384, #5099, #5382). Três
deles têm um defeito pequeno verdadeiro já conferido, e o #5171 tem um teste que passa a falhar em 28/02/2027. Correção
às cegas por um subagente do Claude (Anthropic), conferindo cada achado no código (`pilot-api/grade/GRADER-CLEAN.md`).

| PR | Defeito conhecido do PR | Gemini 4 Neon (Google) | GPT-6.1 Terra (OpenAI) |
| --- | --- | --- | --- |
| #5112 | sim (MÉDIO, custo) | CHANGES, achou; 0 falsos | CHANGES, achou; 3 falsos |
| #5171 | sim (teste que falha em 2027) | READY, não achou; 0 falsos | READY, não achou; 0 falsos |
| #5384 | sim (MÍNIMO, comentário) | READY, não achou; 0 falsos | CHANGES, achou em parte; 1 falso |
| #5099 | não | READY (certo); 0 falsos | CHANGES por um problema que já existia antes do PR (origem trocada) |
| #5382 | sim (MÉDIO, cobrança) | CHANGES, achou; 0 falsos | CHANGES, achou; 0 falsos |

- Gemini: nenhum achado falso; deixou passar dois defeitos pequenos (o do teste com data e o do comentário).
- Terra: 4 achados falsos em 2 PRs e 1 veredito CHANGES por origem trocada; deixou passar o defeito do teste com data.
  Não houve recusa da OpenAI nesta parte.
- Nenhum dos dois achou o teste que falha em 2027, que os dois tinham achado sem testes em 04/12/2026: rodando o teste,
  ele passa hoje.
- Custo desta parte: US$ 4,61 (saldo de uso de US$ 185,05 para US$ 189,66). Total das duas partes: US$ 12,07.

## Leitura do conjunto (12 PRs)

1. Os dois juntos acharam os defeitos de dinheiro, imposto e segurança dos 7 casos de defeito e 3 dos 4 defeitos dos
   PRs "limpos"; ficou de fora o teste que falha por data, que nenhum dos dois achou rodando testes.
2. O Gemini é preciso (nenhum falso em 12 PRs) e deixa passar defeitos pequenos; o Terra acha mais e tem alarmes
   falsos. A regra DC já trata o alarme falso: o autor responde, e o revisor o retira na conferência (RETIRADO), o que
   custa uma rodada (DC (i): no máximo 2).
3. A recusa da OpenAI apareceu só com testes e só em PRs de segurança e de conteúdo sensível (2 de 12); sem testes, o
   Terra respondeu nos dois.
4. Defeito que depende de data não é achado por quem roda o teste hoje: o pedido precisa mandar procurar datas fixas
   nos testes novos (mudança de texto do pedido, a medir).
