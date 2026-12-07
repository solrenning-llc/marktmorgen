# Revisão por API: as cópias e o diff que o revisor lê

Este arquivo descreve a primeira parte do programa da revisão completa de RA (c), do AGENTS.md, em que um revisor de fora das famílias, chamado pela API da OpenRouter, revisa um head de um PR só lendo o código. Por enquanto, `review.py` traz só o que o revisor recebe para ler: as duas cópias do código (`make_trees`) e o diff do PR (`make_diff`). As três ferramentas de leitura (`read_file`, `search` e `list_dir`) vêm no PR seguinte, cada uma com os próprios limites; depois, a chamada à API e a execução (o pedido, os limites, o registro e a linha de comando), no mesmo arquivo. A conferência (DC (e)), a revisão com testes (RA (e)) e a publicação no PR vêm em PRs próprios, depois deles.

## O que estas partes garantem

Cada item abaixo tem teste em `test_review.py`, que roda no CI por `tests/api-review-tool.test.ts`.

1. **As cópias trazem exatamente os arquivos do commit.** `head/` e `base/` são escritas arquivo por arquivo a partir da árvore de cada commit (`git ls-tree` e `git cat-file`): sem `.git`, sem histórico, sem arquivo fora do commit e sem os atributos de exportação (`export-ignore`, `export-subst`) que o `git archive` aplicaria; os atalhos continuam atalhos, e a permissão de execução fica. Um submódulo não tem arquivos neste repositório e fica de fora. Uma cópia que já existe nunca é escrita por cima.
2. **Nada é escrito fora das cópias.** Uma árvore malformada, com duas entradas do mesmo caminho (por exemplo, um atalho e uma pasta), ou com um caminho com `..`, `.`, `.git` ou parte vazia, é recusada, então nenhum arquivo é escrito por um atalho. O destino de um atalho tem no máximo 4.095 bytes, o maior que o Linux aceita.
3. **Nada fica inteiro na memória, e cada limite é explícito.** A saída do git é lida em pedaços de 1 MiB. Cada arquivo é copiado em pedaços de 1 MiB. A árvore de um commit tem no máximo 100.000 entradas (este repositório tem menos de 8.000), e cada entrada, no máximo 8.192 bytes; a que passa disso é recusada antes de ser guardada. O diff tem no máximo 4 MiB, porque um diff maior não cabe inteiro no pedido a um modelo; o maior é recusado com uma mensagem que diz isso, sem ser guardado. Um git que falha dá erro, nunca um diff vazio, e o erro dele vai para um arquivo, para que um erro longo nunca pare o git.
4. **O diff é o de `git diff <base> <head>`**, qualquer que seja a configuração do git do usuário ou do repositório: sem programa externo de diff nem conversão de texto, sem cor, com os prefixos `a/` e `b/`, com o caminho a partir da raiz e com a mudança de cada submódulo, pelos identificadores dos commits. Um arquivo de texto grande nunca vira "Binary files differ" (`core.bigFileThreshold` no maior valor que o git aceita), e os caminhos são escritos como o git escreve por padrão, só em ASCII (`core.quotePath`).
5. **Uma linha que não é UTF-8 nunca parece outra.** A linha UTF-8 aparece como é. A linha que não é UTF-8 aparece com `!` antes dela, com cada barra invertida dobrada (`\\`), com cada byte que não é UTF-8 escrito `\xNN` e com um aviso no fim que explica isso. Nenhuma linha do `git diff` começa com `!`, então a linha marcada nunca se confunde com uma linha UTF-8, qualquer que seja o texto dela, mesmo um que copie o aviso, e se lê de volta exatamente.

## O que fica para o servidor, e não para este programa

O programa não é uma barreira contra quem controla a máquina em que ele roda. Até existir o servidor dos revisores, ele roda na sessão do autor (RA (d)), e os controles são os de RA (c) e (d). No servidor, cada revisão vai rodar como um usuário sem privilégios, que só lê as cópias daquela revisão e só alcança a API; isso vem no PR da configuração do servidor, e não neste.

## O que estas partes não fazem

- Não dão ao revisor nenhuma ferramenta de leitura: isso vem no PR seguinte.
- Não chamam a API, não montam o pedido, não aplicam os limites de custo, de turnos e de cada rodada e não escrevem o registro da execução.
- Não publicam nada no PR, não fazem a conferência e não rodam testes.
- Não decidem se o PR está pronto: isso continua com DC (j) e com quem enfileira.
