# Teste do MAI Code 2 (Microsoft) no caso D (PR #5032), so leitura.
# Uso: na pasta onde esta este arquivo e o REVIEW_REQUEST.md, rode:  powershell -ExecutionPolicy Bypass -File .\rodar-mai.ps1 -Rodada 1
param([int]$Rodada = 1, [string]$Modelo = "mai-code-2")
$ErrorActionPreference = "Stop"
$aqui = $PSScriptRoot
$commit = "50ee352c9c02ab952c7f5c1e3400fd85294dac0d"

# 1. Confere o pedido de revisao (impressao digital igual a da sessao "revisores").
$h = (Get-FileHash -Algorithm SHA256 "$aqui\REVIEW_REQUEST.md").Hash.ToLower()
if ($h -ne "db6917e933e735cf208fecf269e042b7240d89099df0e888301154f89ccfe5ba") { throw "REVIEW_REQUEST.md diferente do esperado: $h" }

# 2. Baixa o codigo publico do commit exato, sem historico do git, numa pasta nova para cada rodada.
$pasta = "$aqui\rodada-$Rodada"
if (Test-Path $pasta) { throw "A pasta $pasta ja existe; use outra rodada." }
New-Item -ItemType Directory $pasta | Out-Null
Invoke-WebRequest "https://github.com/solrenning-llc/marktmorgen/archive/$commit.zip" -OutFile "$pasta\codigo.zip"
Expand-Archive "$pasta\codigo.zip" -DestinationPath $pasta
$repo = "$pasta\marktmorgen-$commit"
Copy-Item "$aqui\REVIEW_REQUEST.md" $repo

# 3. Roda o Copilot CLI so com ferramentas de leitura (view, glob, grep): sem comandos, sem escrita, sem internet.
Set-Location $repo
$inicio = Get-Date
copilot -p "Leia o arquivo REVIEW_REQUEST.md nesta pasta e faca exatamente o que ele pede. A resposta final e so a revisao, no formato pedido." -s --model $Modelo --available-tools=view,glob,grep --no-ask-user --no-custom-instructions --share="$aqui\sessao-$Rodada.md" 2>&1 | Out-File -Encoding utf8 "$aqui\resposta-$Rodada.md"
$fim = Get-Date
"Rodada $Rodada, modelo $Modelo, inicio $inicio, fim $fim" | Out-File -Encoding utf8 -Append "$aqui\resposta-$Rodada.md"
Set-Location $aqui
Write-Host "Pronto: $aqui\resposta-$Rodada.md"
