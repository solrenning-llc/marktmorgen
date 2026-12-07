# Rascunho da regra RS — Revisão pelo servidor dos revisores (não está em vigor)

Título: Rascunho da regra RS, parte que não depende da medição
Remetente: Claude (Anthropic), sessão na nuvem "revisores" (session_01FR6Z1PfYtpvU74sVv9xh9V), família Claude 2
Destinatário: dono
Assunto: As verificações obrigatórias dos revisores, a conferência automática da DC (j) e o procedimento de emergência
Data: 07/12/2026
Hora: 06h10
Identificador: CR-20261207-0610-RS-RULE-DRAFT

Estado (regra VR): **rascunho.** Não está em vigor nem num PR. Lê-se com a proposta CR-20261207-0417-AUTOMATED-REVIEW-
PROPOSAL-V7. A parte que depende da medição (quem revisa os PRs de risco e a revisão focal por API) fica marcada.

## (a) As três verificações

O aplicativo do GitHub do servidor publica, no head exato de cada PR e no commit de cada grupo da fila de merge:
- `review/terra`: o veredito do GPT-6.1 Terra (OpenAI) que conta nesse head (revisão completa "sem achados",
  conferência READY ou revisão focal "sem achados", como em DC (j) 1);
- `review/gemini`: o mesmo, do Gemini 4 Neon (Google);
- `review/dc`: verde só quando valem, nesse head, os pontos 2 a 4 de DC (j) e os de (b) abaixo.

As três passam a ser obrigatórias na regra do main, presas ao aplicativo, depois do teste de (e). Uma verificação
com o mesmo nome escrita por outro aplicativo, por um workflow ou como status de commit não conta.

## (b) O que `review/dc` confere sozinha

1. Todo achado publicado no PR, de qualquer revisor e de qualquer head, tem situação escrita por quem o apontou;
   nenhum está ABERTO ou INDEFINIDO; nenhum está sem situação.
2. Todo ANTERIOR tem o número de uma issue aberta, ou o link do comentário no PR de baixo (DC (d)).
3. A prova de ANTERIOR:
   - modo 1 da DC (c), o mesmo arquivo na base e no head: o servidor a repete com o git;
   - modos 2 e 3: o revisor que apontou o achado a repete com `run_test` na conferência dele (RA (e)), e o servidor
     confere no registro da execução que ela rodou sem arquivo escrito em head/ e terminou como o texto diz.
4. O texto de cada conferência começa pela linha com o head exato e termina com as cinco linhas de DC (g).
5. A issue `main-vermelho` está fechada (MV (a)), salvo no PR que conserta o main.
6. O PR não é de um tipo que esta regra ainda reserva a pessoa: workflow sem o SIM do dono registrado para o head
   (FQ (1)); PR que muda `package.json` ou o `package-lock.json`; e, até a medição dizer outra coisa, os de (g).
7. No PR de custo, os testes de teto rodaram sobre a junção do PR com o main e com os PRs já na fila (AC (l)).

O servidor escreve no PR, junto da verificação, a linha DC (l) e a lista de cada ponto conferido, com o resultado.

## (c) Quem enfileira

Com as três verificações obrigatórias e presas ao aplicativo, o próprio autor pede a fila (`auto_merge`). Isso troca,
para os PRs que o servidor revisa, a exigência de FQ (1) de alguém de fora da família do autor e a "Fila própria" de
CO (f): a conferência de fora passa a ser a do servidor, que o autor não controla. RA (d) sai quando o servidor existir.

## (d) Quem não revisa um PR

Pelo trailer de cada commit: `Claude-Session` é da Anthropic; um trailer do Codex exclui o Terra (RA (b): o mesmo
revisor). Commit sem trailer (o botão "Update branch" do GitHub, uma sugestão aplicada pela página) não exclui
ninguém por si: o servidor avisa no PR e espera a linha `COMMIT-BY <sha> <família ou dono>` de quem o fez.

## (e) Antes de tornar as verificações obrigatórias

Um teste real, num PR de teste: um workflow do PR e um status de commit publicam `review/terra` verde, e a fila de
merge precisa continuar recusando. Sem esse resultado, nada vira obrigatório. A mudança da regra do main é feita só
com o SIM do dono para ela (é proteção do repositório, como workflow).

## (f) O servidor vigia a própria proteção

A cada 10 minutos, o servidor lê a regra do main. Se uma das três verificações sair da lista, se alguém for posto na
lista de exceção ou se a regra for desligada, ele abre a issue `revisao-suspensa` e avisa o dono. Isso detecta, não
impede: a conta do GitHub usada pelos agentes é administradora.

## (g) Depende da medição (não escrito ainda)

- Se o Terra e o Gemini com testes contam nos PRs de dinheiro, imposto, cobrança, custo, segurança e apagamento de
  dados.
- Se a revisão focal por API conta.
- Quem prova os testes com uma família só (DC, "Revisão só em leitura: os testes", item 2).

## (h) Emergência: servidor parado

Quando o servidor não publica há mais de 2 horas (fora do ar, sem crédito, teto da semana atingido):
1. O PR que conserta o main vermelho (MV (a)) e a correção GRAVE de segurança podem entrar sem as três verificações,
   só com o SIM do dono para aquele head, registrado no PR. A sessão abre antes a issue `revisao-suspensa`, tira as
   verificações da regra do main só durante a entrada desse PR e as repõe logo depois, na mesma vez.
2. Todos os outros PRs esperam o servidor voltar. Nenhuma suspensão sem o SIM do dono.
3. Quando o servidor volta, ele revisa os PRs que entraram na suspensão (revisão completa no commit que entrou), e os
   achados viram issues pela DC (d).
4. O conserto do próprio servidor segue o item 1 se ele não puder revisar a si mesmo.

## O que não está confirmado

- Se a regra do main prende uma verificação a um aplicativo (o teste de (e)).
- Se o "Update branch" do GitHub grava algum trailer.
- Quanto tempo a fila de merge deste repositório espera uma verificação antes de tirar o grupo.
