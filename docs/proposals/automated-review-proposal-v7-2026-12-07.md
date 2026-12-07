# Revisão automática dos PRs: proposta do servidor dos revisores, versão 7

Título: Proposta do servidor dos revisores de outras empresas, versão 7
Remetente: Claude (Anthropic), sessão na nuvem "revisores" (session_01FR6Z1PfYtpvU74sVv9xh9V), família Claude 2
Destinatário: dono
Assunto: O que muda da versão 6 para a 7, o custo medido em PRs reais, a nova ordem da construção e a decisão pedida
Data: 07/12/2026
Hora: 04h17
Identificador: CR-20261207-0417-AUTOMATED-REVIEW-PROPOSAL-V7
Substitui: CR-20261207-0412-AUTOMATED-REVIEW-PROPOSAL-V7 (rascunho não enviado, lido por um leitor sem contexto)

Estado (regra VR): **proposta.** Nada disto está construído, aprovado ou em vigor. Não muda nenhum preço, limite,
comissão, trava, flag ou proibição. Lê-se junto da versão 5 (CR-20261204-1619-AUTOMATED-REVIEW-PROPOSAL-V5) e das
mudanças da versão 6 (CR-20261204-1922-AUTOMATED-REVIEW-PROPOSAL-V6-CHANGES): valem as duas, com todas as correções
da 6, salvo o que esta versão diz expressamente que muda.

## 1. Para que serve e objetivo

- **Para que serve:** tirar do dono e de qualquer sessão do Claude a revisão e a ida para a fila de cada PR.
- **Objetivo:** todo PR recebe as duas revisões de fora (GPT-6.1 Terra, da OpenAI, e Gemini 4 Neon, do Google), e o
  próprio GitHub recusa a entrada no main sem o READY dos dois no head exato e sem a conferência da DC (j).

## 2. O que mudou desde a versão 6 (fatos)

1. **A regra RA está no main.** A revisão completa e a conferência por API contam (RA (a)); com testes, o Terra e o
   Gemini contam também em PRs de ferramentas e do correio (RA (e)). Não contam ainda: a revisão focal por API, e a
   revisão só em leitura ou por API nos PRs de dinheiro, imposto, cobrança, custo, segurança e apagamento de dados
   (RA (e), "Continuam como na DC"). Hoje quem roda o programa é esta sessão, autora dos PRs (RA (d), issue #5542).
2. **Só existe uma família Claude trabalhando.** A conta do Claude 1 terminou em 07/12/2026. Hoje esta sessão
   enfileira os próprios PRs pela "Fila própria" de CO (f), por ordem do dono de 05/12/2026 (registrada em CO (f)).
3. **Custo medido em PRs reais** (30 PRs, #5507 a #5545, US$ 53,96 no total, sem a taxa da OpenRouter):

   | Revisor | Revisão completa (média) | Conferência (média) | Execuções |
   | --- | --- | --- | --- |
   | GPT-6.1 Terra (OpenAI) | US$ 0,16 | US$ 0,10 | 95 |
   | Gemini 4 Neon (Google) | US$ 0,87 | US$ 0,53 | 62 |
   | MiniMax M3.1 Flash (MiniMax) | US$ 0,06 | US$ 0,04 | 32 |
   | DeepSeek V4.1 Flash (DeepSeek), reprovado no teste | cerca de US$ 0,03 | não medido | 0 em PRs reais |

   Um PR do começo ao fim, revisado pelo Terra e pelo Gemini com testes: **média de US$ 2,38**, de US$ 0,54 a
   US$ 3,62, em 21 PRs (#5519 a #5545), todos de ferramenta ou de regra.
4. **Defeito no programa de teste, corrigido nele:** o Gemini só lia o primeiro bloco JSON da saída de um teste. Por
   isso a qualidade do Gemini com testes foi medida com essa falha; a versão corrigida ainda não foi medida.
5. **A proteção do main foi lida em 07/12/2026, só leitura** (regra 26510779): sem exceção cadastrada; o main não
   pode ser apagado nem reescrito; PR obrigatório; as 9 verificações "All checks (...)" obrigatórias; fila de merge.
   **Falta:** o veredito dos revisores não é verificação obrigatória. **Limite:** a conta do GitHub que todos os
   agentes usam é administradora e pode mudar essa regra (seção 6, item 1).
6. **O MiniMax sai da escala.** Não foi medido com testes. Os dois revisores de todo PR passam a ser o Terra e o Gemini.

## 3. Nova ordem: primeiro a medição e a regra, depois o programa

O leitor sem contexto mostrou que a versão anterior desta proposta travaria: os PRs de segurança do próprio servidor
(isolamento, chaves, instalação) não têm hoje quem dê revisões que contem, porque a RA não conta Terra e Gemini em
PRs de segurança e só existe uma família Claude. A versão 5 já tinha posto a regra primeiro; esta volta a essa ordem.

1. **Medição autorizada (US$ 5 a 8), feita primeiro.** Terra e Gemini, com testes e com a correção do Gemini, em PRs
   antigos de resposta conhecida de dinheiro, imposto e segurança, e na revisão focal de uma junção do main. É ela que
   pode mostrar se esses dois revisores bastam também nesses PRs. Sem ela, a regra não pode mudar.
2. **PR da regra (só texto).** Com o resultado da medição: quem revisa os PRs de risco, a revisão focal por API, quem
   prova os testes com uma família só, o que a verificação `review/dc` confere (seção 4, item 4), o procedimento de
   emergência (seção 6, item 2) e como o RA (d) e a "Fila própria" saem quando o servidor existir. Se a medição
   reprovar, o PR diz o que continua exigindo pessoa, e o dono decide.
3. **Programa, em PRs pequenos,** só depois do PR da regra: montagem das árvores e dos pedidos; chamada à API, tetos e
   registro; `run_test` e o isolamento (com os achados abertos do #5538: A1, A2, N29 e N30); publicação; disparo.
4. **Instalação do servidor** e os passos do dono (seção 7).

## 4. O desenho, com as mudanças da versão 7

1. **Usuários do sistema:** `svc` (chaves, rede só pelo proxy), `ferramentas` (as três ferramentas de leitura, sem
   rede) e **um usuário descartável por execução de teste**, criado e apagado a cada `run_test`, sem rede. As cópias
   head/ e base/ que o modelo lê são de `svc` e só de leitura para os outros; o teste roda numa cópia à parte. Assim
   um teste do PR não muda o que o revisor lê, nem a execução de outro PR. `/proc` montado com `hidepid=2`; as chaves
   só em arquivos de `svc`, nunca em variável de ambiente.
2. **Dependências dos testes só do main:** a pasta `node_modules` é instalada por um passo à parte, a partir do
   `package-lock.json` do main, sem rede para o teste. Um PR que muda `package.json` ou o `package-lock.json` não tem
   os testes rodados pelo servidor e vai para a revisão por pessoa (seção 6, item 3).
3. **Publicação da saída:** antes de publicar, a busca das chaves procura também cada linha de cada chave e as formas
   codificadas; achando, não publica e avisa. As correções da versão 6 (item 24) continuam.
4. **Três verificações do aplicativo, obrigatórias na regra do main:** `review/terra`, `review/gemini` e `review/dc`.
   A `review/dc` só fica verde quando, no head exato: todo achado de qualquer revisor tem situação escrita por quem o
   apontou, nenhum está ABERTO ou INDEFINIDO, todo ANTERIOR tem o número da issue, e o PR não é de um tipo que a regra
   ainda reserva a pessoa (workflow sem o SIM do dono para o head, PR de custo sem os testes de teto da junção).
   O que ela não confere sozinha (a prova de ANTERIOR pelos modos 2 e 3 da DC (c)) fica escrito no PR da regra.
5. **Antes de exigir as verificações, um teste real:** confirmar que a regra do main as prende ao aplicativo, de modo
   que um workflow de PR ou um status de commit com o mesmo nome não as satisfaça. Sem isso, nada vira obrigatório.
6. **Fila de merge:** o servidor publica as três verificações também no commit do grupo da fila, só quando cada PR do
   grupo as tem verdes no próprio head; lê os ramos da fila a cada minuto (sem porta aberta para a internet), dentro
   do prazo de espera da fila.
7. **Quem é excluído de revisar:** pelo trailer do commit. Commit sem trailer (botão "Update branch" do GitHub,
   sugestão aplicada pela página) não exclui ninguém por si; o servidor avisa e espera a declaração de quem o fez.
8. **Versão do modelo vigiada:** se a OpenRouter devolver outra versão do Terra ou do Gemini, o servidor para de
   publicar READY e avisa, até um teste novo (RA (b)).
9. **Tetos de gasto:** teto por semana em cada chave e teto por PR (previsão: US$ 8), com aviso ao chegar a 85%.
10. **Gemini:** o registro guarda a saída como o revisor a recebeu (já embrulhada) e o SHA-256 dela.

## 5. Custo

| Item | Quanto | Quem paga | Fonte |
| --- | --- | --- | --- |
| Medição (passo 1) | de US$ 5 a 8 | crédito já comprado | autorizada pelo dono em 07/12/2026, por volta da 01h25 |
| Revisões | média de US$ 2,38 por PR, mais 5,5% (mínimo de US$ 0,80 por compra) e IOF no cartão | o dono | medido em 21 PRs |
| Servidor | de € 5,99 a € 16,99 por mês, sem imposto, mais IOF no cartão | o dono | página da Hetzner lida em 04/12/2026; **não reconferido hoje** |

Os dois últimos entram nos custos fixos da Solrenning LLC (FX275) quando forem contratados. Por volume (previsão, só
revisão de ponta a ponta, sem revisões focais nem repetições): 5 PRs por semana, cerca de US$ 55 por mês; 5 PRs por
dia, cerca de US$ 380 por mês. Crédito lido às 04h10: cerca de US$ 44 restantes.

## 6. Limites que a proposta não resolve sozinha

1. **A conta do GitHub é administradora.** Um agente pode mudar ou desligar a regra do main. O servidor lê a regra a
   cada 10 minutos e, se ela mudar, abre uma issue e avisa; isso detecta, não impede. Impedir exige que a regra seja de
   outra conta, que os agentes não usem: decisão futura do dono.
2. **Servidor parado para tudo.** Com as verificações obrigatórias, um servidor fora do ar, sem crédito ou com o teto
   atingido impede todo merge, inclusive o conserto do main vermelho. O PR da regra traz o procedimento de emergência:
   quem pode tirar as verificações, por quanto tempo, com issue aberta antes e reposição depois.
3. **O que continua pedindo pessoa** até a medição e a regra dizerem outra coisa: PRs de workflow (SIM do dono), PRs
   que mudam dependências, e os PRs de risco se a medição reprovar.

## 7. Passos do dono (no fim, não agora; alguns se repetem)

1. Criar a máquina na Hetzner (cartão do dono).
2. Colar o comando de instalação.
3. Criar as chaves na OpenRouter, com os tetos ditos no comando; recarregar o crédito quando o servidor avisar.
4. Criar e instalar o aplicativo do GitHub.
5. Dizer SIM à mudança da regra do main que torna as três verificações obrigatórias.

## 8. O que não está confirmado

- O preço da Hetzner hoje (a página só mostra preços num navegador) e o imposto para o dono no Brasil.
- Se a regra do main prende uma verificação obrigatória a um aplicativo (item 4.5).
- O prazo de espera da fila de merge deste repositório.
- Se Terra e Gemini bastam nos PRs de risco e na revisão focal (é o que a medição do passo 1 mede).
- A média de US$ 2,38 é de PRs de ferramenta e de regra; PRs de código do site podem custar diferente.
