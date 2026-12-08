# Revisão por API: o diff que o revisor lê

Este arquivo descreve a primeira parte do programa da revisão completa de RA (c), do AGENTS.md, em que um revisor de fora das famílias, chamado pela API da OpenRouter, revisa um head de um PR só lendo o código. Por enquanto, `review.py` traz só o diff do PR (`make_diff`), como o revisor o lê. As duas cópias do código, só para leitura, vêm no PR seguinte; depois, as três ferramentas de leitura (`read_file`, `search` e `list_dir`), cada uma com os próprios limites, e a chamada à API e a execução (o pedido, os limites, o registro e a linha de comando), no mesmo arquivo. A conferência (DC (e)), a revisão com testes (RA (e)) e a publicação no PR vêm em PRs próprios, depois deles.

## O que esta parte garante

Cada item abaixo tem teste em `test_review.py`, que roda no CI por `tests/api-review-tool.test.ts`.

1. **Cada commit é o que o identificador diz.** Cada commit é dado pelo identificador completo, no formato do repositório (SHA-1 ou SHA-256), nunca por um nome de ramo ou de arquivo: o identificador do outro formato é recusado, porque, com 40 dígitos num repositório SHA-256, o git o leria como um começo de identificador ou como um nome de ramo, e, com 64 dígitos num repositório SHA-1, como um nome de ramo. O git roda sem os objetos substitutos (`git replace`), então o identificador sempre quer dizer o conteúdo daquele commit.
2. **Cada limite é explícito.** O diff tem no máximo 4 MiB na forma em que o revisor o lê, com as marcas do item 5, porque um diff maior não cabe inteiro no pedido a um modelo; o maior é recusado com uma mensagem que diz isso, antes de mais coisa ser guardada.
3. **O que fica na memória.** A saída do git é lida em pedaços de no máximo 1 MiB. Fica na memória o diff pronto (no máximo 4 MiB). A linha que não cabe no limite é recusada antes de ser decodificada, porque nenhuma linha aparece menor que os bytes dela; a linha que não é UTF-8 é decodificada em pedaços de no máximo 1 MiB; cada pedaço é escrito assim que fica pronto, e o limite é conferido depois de cada um, então nem uma linha longa é montada inteira de uma vez. Um git que falha dá erro, com a mensagem dele, nunca um diff vazio; o erro do git vai para um arquivo, para que um erro longo nunca o pare.
4. **O diff é o de `git diff <base> <head>`**, qualquer que seja a configuração do git do usuário ou do repositório: sem programa externo de diff nem conversão de texto, sem cor, com os prefixos `a/` e `b/`, com o caminho a partir da raiz, com três linhas de contexto, o algoritmo padrão, as renomeações achadas (até o limite padrão do git, de 1.000 arquivos), sem arquivo de ordem, com os identificadores completos e com a mudança de cada submódulo, pelos identificadores dos commits. Os atributos são lidos da árvore vazia do git, a do formato do repositório, então nem o `.gitattributes` do commit, nem o da pasta de trabalho, nem o do usuário marcam um arquivo de texto como binário; o `info/attributes` do próprio repositório ainda seria lido pelo git, então o repositório que tem um é recusado. Só um arquivo que o git acha binário pelo conteúdo aparece como "Binary files differ": um arquivo de texto grande nunca (`core.bigFileThreshold` no maior valor que o git aceita). Os caminhos são escritos como o git escreve por padrão, só em ASCII (`core.quotePath`).
5. **Uma linha que não é UTF-8 nunca parece outra.** A linha UTF-8 aparece como é. A linha que não é UTF-8 aparece com `!` antes dela, com cada barra invertida dobrada (`\\`), com cada byte que não é UTF-8 escrito `\xNN` e com um aviso no fim que explica isso. Nenhuma linha do `git diff` começa com `!`, então a linha marcada nunca se confunde com uma linha UTF-8, qualquer que seja o texto dela, mesmo um que copie o aviso, e se lê de volta exatamente.

## O que fica para o servidor, e não para este programa

O programa não é uma barreira contra quem controla a máquina em que ele roda. Até existir o servidor dos revisores, ele roda na sessão do autor (RA (d)), e os controles são os de RA (c) e (d). No servidor, cada revisão vai rodar como um usuário sem privilégios, que só lê as cópias daquela revisão e só alcança a API; isso vem no PR da configuração do servidor, e não neste.

## O que esta parte não faz

- Não faz as cópias do código nem dá ao revisor nenhuma ferramenta de leitura: isso vem nos PRs seguintes.
- Não chama a API, não monta o pedido, não aplica os limites de custo, de turnos e de cada rodada e não escreve o registro da execução.
- Não publica nada no PR, não faz a conferência e não roda testes.
- Não decide se o PR está pronto: isso continua com DC (j) e com quem enfileira.
