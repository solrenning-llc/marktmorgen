# O servidor dos revisores

Uma máquina só dos revisores (RA (d) do `AGENTS.md`). A cada dois minutos ela olha os PRs abertos, faz a revisão ou a conferência por API que o PR mais antigo está devendo, com o GPT-6.1 Terra e o Gemini 4 Neon, e a publica no PR. Ela não incorpora nem enfileira nada.

## Instalar

É preciso uma máquina nova com Ubuntu 24.04, usada só para isto, e três coisas que só o dono tem: a chave do OpenRouter, o número do aplicativo do GitHub (App ID) e a chave privada dele. Como `root`:

```bash
curl -fsSLo install.sh https://raw.githubusercontent.com/solrenning-llc/marktmorgen/main/tooling/api-review/server/install.sh && bash install.sh
```

O programa pede as três, uma de cada vez. As duas chaves não aparecem na tela enquanto são digitadas ou coladas. No fim, ele experimenta tudo o que uma revisão precisa, sem gastar nada no OpenRouter e sem escrever nada no GitHub, e só então liga o servidor; se algo falhar, ele para e diz o quê. Rodar de novo o mesmo comando conserta uma instalação interrompida e troca uma chave: Enter, sem digitar nada, mantém a que já está lá.

O aplicativo do GitHub precisa só destas permissões, e só neste repositório: "Pull requests", leitura e escrita; e "Checks", leitura.

## O que cada arquivo faz

- `install.sh`: instala tudo e pode ser rodado de novo. Desliga também o `AF_VSOCK`, a linha entre uma máquina virtual e a que a hospeda, que o espaço de rede de um teste não fecha; o `selftest.py` confere primeiro que ele não abre.
- `update.sh`: antes de cada passada, traz do `main` o programa e, quando o `package-lock.json` mudou, os pacotes e o navegador que os testes usam. Uma mudança nestes arquivos, incorporada ao `main`, chega ao servidor sozinha; `install.sh`, `openrouter.conf`, `configure.py`, `review.service` e `review.timer` são a exceção: valem quando `install.sh` é rodado de novo.
- `configure.py`: os limites. Cada execução gasta no máximo US$ 10, uma margem de segurança bem acima do que ela custa (perto de US$ 1 as duas): o programa encerra a revisão quando o pior caso das duas chamadas seguintes não cabe mais nela. O dia inteiro gasta no máximo US$ 20, que é o limite da própria chave na OpenRouter, e um par só começa quando o que duas revisões caras costumam custar (US$ 4) ainda cabe no dia; e só entram os PRs do dono abertos depois da instalação, dos ramos `claude/`.
- `openrouter.conf`: o único lugar que conhece a chave do OpenRouter. O programa que revisa chama a API sem chave, e este proxy, na própria máquina, a acrescenta.
- `review.service` e `review.timer`: ligam uma passada (`../serve.py`) dois minutos depois do fim da anterior.
- `selftest.py`: o que `install.sh` experimenta no fim.
- `test_server.py`: os testes que não precisam de servidor.

## Ver e parar

O que ele está fazendo: `journalctl -u review -n 50`. Parar: `systemctl disable --now review.timer` (e `systemctl stop review.service`, se houver uma passada no meio: ela termina de guardar o que já fez). Ligar de novo: `systemctl enable --now review.timer`.

Quando o servidor precisa de uma pessoa, ele escreve isso uma vez no PR, com o que fazer. O autor do PR responde num comentário com uma linha só, sendo N o número da execução: `Run N counts` (ela conta), `Run N does not count` (não conta, e outra é feita) ou `Publish run N again` (publicá-la de novo, quando a publicação parou no meio; isso só acontece meia hora depois da tentativa anterior, para que nada dela ainda possa chegar).
