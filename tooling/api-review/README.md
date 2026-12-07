# Revisão por API: o programa da revisão completa só em leitura

Este programa faz a revisão completa de RA (c), do AGENTS.md: um revisor de fora das famílias, chamado pela API da OpenRouter, revisa um head de um PR só lendo o código, e o programa guarda tudo o que a regra manda publicar. É a primeira parte do programa dos revisores automáticos. A conferência (DC (e)), a revisão com testes (RA (e)) e a publicação no PR vêm em PRs próprios, depois deste.

```bash
python3 -I tooling/api-review/review.py <repo> <pr> <head> <base> <terra|gemini> <pasta nova> [--budget USD] [--turns N] [--rehearsal arquivo]
```

`<head>` e `<base>` são os identificadores completos, de 40 caracteres; a base é a de DC, "Quatro termos". A pasta não pode existir: cada execução tem a sua. Nela ficam as duas cópias lidas pelo revisor (`trees/head` e `trees/base`), o texto final (`answer.md`), a conversa inteira (`messages.json`), uma linha por chamada à API (`log.jsonl`) e o registro da execução (`run.json`). `--rehearsal` repete respostas prontas, de um arquivo JSON, sem rede e sem custo; é o que os testes usam.

Os revisores são dois dos três de RA (b): `terra` (GPT-6.1 Terra, da OpenAI, teto padrão de US$ 1,50) e `gemini` (Gemini 4 Neon, do Google, teto padrão de US$ 3,00), os dois com esforço `high`, 64.000 tokens de saída por chamada e 45 turnos. O terceiro, o MiniMax M3.1 Flash, não está neste programa.

## O que o programa garante

Cada item abaixo tem teste em `test_review.py`, que roda no CI por `tests/api-review-tool.test.ts`.

1. **O pedido é o texto fixado.** O pedido vem de `docs/outside-review-api-full-request.md` e o aviso de limite, de `docs/outside-review-api-limit-notices.md`, os dois do mesmo checkout do programa, que `tests/agents-ra-section.test.ts` fixa pelo SHA-256. Os marcadores são preenchidos com o PR, o head, a base e as rodadas, e o diff entra por último, para que nada dentro dele seja tomado por marcador. Um marcador que falta ou que sobra para a execução antes de qualquer chamada.
2. **O diff é o de `git diff <base> <head>`**, sem programa externo de diff nem conversão de texto configurados no git.
3. **O revisor só lê as duas cópias.** As cópias são escritas arquivo por arquivo a partir da árvore de cada commit (`git ls-tree` e `git cat-file`): exatamente os arquivos do commit, com os atalhos e a permissão de execução, sem `.git`, sem histórico e sem os atributos de exportação (`export-ignore`, `export-subst`) que o `git archive` aplicaria. `read_file` devolve uma linha mais longa que um resultado em pedaços, pela posição do primeiro caractere (`from_char`). `read_file` e `list_dir` recusam todo caminho que, resolvidos os atalhos, sai de `head/` ou de `base/`, e todo caminho por `.git` ou `node_modules`. `search` usa `git grep --no-index`, que não segue atalhos, e recusa `..` no filtro.
4. **Os limites são aplicados antes de cada chamada.** Com o gasto acima de 85% do teto, ou na última chamada pelo teto de turnos, o programa manda o aviso de limite. Se o revisor ainda chamar uma ferramenta, as chamadas são recusadas e vai mais uma chamada, sem ferramentas, como RA (c) descreve. Uma resposta sem custo válido na contagem de uso (um número finito, não negativo) encerra a execução, porque sem ele o teto não pode ser aplicado; o texto dela fica guardado como a resposta. Uma nova tentativa depois de uma falha só é feita com o gasto abaixo de 85% do teto.
5. **Nada é perdido nem escondido do registro.** O `run.json` é escrito em toda execução que chegou à revisão (depois das cópias, do diff e do pedido prontos): a que terminou, a cortada por um teto (`budget`, `turns` ou `tokens`), a que falhou e a interrompida. Ele traz o motivo da falha, o custo, os identificadores das chamadas na API, o SHA-256 do pedido, o da resposta e o do programa, o modelo e o fornecedor que atenderam, o que chegou da chamada cortada, marcado como incompleto (`cut_replies`: o texto, as chamadas de ferramenta com os identificadores, o raciocínio, o custo e o motivo do corte), se o custo é conhecido (`cost_known`) e se a execução pode contar como revisão completa (`may_count`): só a execução real, não o ensaio, que terminou sozinha, sem nenhuma resposta cortada pelo limite de tokens, com as três linhas do fim no formato pedido e com READY ou CHANGES. Uma CHANGES cujo texto diz que algo que o diff toca ficou sem conferir também não conta (RA (c)); isso se lê no texto, e quem lê é quem enfileira, não o programa. A que não conta continua com os achados dela.
6. **A chave nunca passa pelo programa.** Ele manda só `Bearer placeholder`; quem acrescenta a chave é a rede em que ele roda. O código do programa não lê nenhuma variável de ambiente.
7. **O resultado de ferramenta chega inteiro ao Gemini.** A rota do Google passa só o primeiro objeto JSON que acha no texto de um resultado (medido em 07/12/2026); por isso, para o Gemini, o resultado vai dentro de um objeto próprio, `{"output": ...}`. Para o GPT-6.1 Terra, vai como está, como foi medido.
8. **Erros passageiros não custam o que já foi pago, e nenhum custo fica de fora.** Uma recusa ou queda antes de a resposta começar (408, 429, 5xx, conexão que falha) é tentada de novo, com espera, sem perder a conversa. Um fluxo que começou pode ter sido cobrado, então nunca é tentado de novo: se ele for cortado (queda, erro no meio do fluxo ou fim sem `[DONE]`), a execução para, o custo que chegou é somado, ou fica marcado como desconhecido (`cost_known` falso), com o identificador da chamada no registro, para conferir na página de atividade da conta da API, e tudo o que chegou dele fica em `cut_replies`. Um erro que não muda encerra a execução.

## O que fica para o servidor, e não para este programa

O programa não é uma barreira contra quem controla a máquina em que ele roda. Até existir o servidor dos revisores, ele roda na sessão do autor (RA (d)), e os controles são os de RA (c) e (d). No servidor, cada revisão vai rodar como um usuário sem privilégios, que só lê as cópias daquela revisão e só alcança a API; isso vem no PR da configuração do servidor, e não neste. O item 3 acima é uma conferência do programa; o isolamento pelo sistema é do servidor.

## O que este programa não faz

- Não manda a descrição nem os comentários do PR ao revisor, porque o pedido fixado diz que eles não fazem parte da revisão. A lista de achados de um PR fechado pela DC (i), que fica na descrição do PR novo, continua sendo conferida por quem enfileira.
- Não publica nada no PR, não faz a conferência e não roda testes: são os PRs seguintes.
- Não decide se o PR está pronto: isso continua com DC (j) e com quem enfileira.
