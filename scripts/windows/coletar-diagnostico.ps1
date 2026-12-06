# Coleta um relatorio de como o sistema esta rodando de fato neste computador.
# NAO le senhas, tokens nem enderecos de banco: do .env so mostra uma lista fixa
# de opcoes sem segredo. Gera .local-runtime\diagnostico.txt para enviar ao suporte.
$ErrorActionPreference = 'Continue'
$ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$RuntimeDir = Join-Path $ProjectRoot '.local-runtime'
New-Item -ItemType Directory -Path $RuntimeDir -Force | Out-Null
$Report = Join-Path $RuntimeDir 'diagnostico.txt'
$script:Out = New-Object System.Collections.Generic.List[string]

function Add-Line([string]$Text) { $script:Out.Add($Text) }
function Section([string]$Title) { Add-Line ''; Add-Line ('=== ' + $Title + ' ===') }
function Try-Section([string]$Title, [scriptblock]$Block) {
  Section $Title
  try { $result = & $Block; if ($null -ne $result) { ($result | Out-String).TrimEnd().Split("`n") | ForEach-Object { Add-Line $_.TrimEnd() } } }
  catch { Add-Line ('ERRO: ' + $_.Exception.Message) }
}

Add-Line ('Diagnostico gerado em ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
Add-Line ('Pasta do projeto: ' + $ProjectRoot)

Try-Section 'Windows e hardware' {
  $os = Get-CimInstance Win32_OperatingSystem
  $disk = Get-PSDrive -Name ($ProjectRoot.Substring(0,1)) -ErrorAction SilentlyContinue
  "Sistema: $($os.Caption) $($os.Version)"
  "Ligado desde: $($os.LastBootUpTime)"
  "Memoria livre: $([math]::Round($os.FreePhysicalMemory/1024)) MB de $([math]::Round($os.TotalVisibleMemorySize/1024)) MB"
  if ($disk) { "Disco $($disk.Name): livre $([math]::Round($disk.Free/1GB,1)) GB" }
}

Try-Section 'Versoes' {
  "Node: $(& node -v 2>&1)"
  if (Get-Command git -ErrorAction SilentlyContinue) { "Codigo (git): $(& git -C $ProjectRoot log -1 --format='%h %ad %s' --date=short 2>&1)" } else { 'git nao instalado (nao e obrigatorio)' }
  "Frontend compilado (dist): $(Test-Path (Join-Path $ProjectRoot 'dist\index.html'))"
  "Supervisor presente (local-server\app.js): $(Test-Path (Join-Path $ProjectRoot 'local-server\app.js'))"
}

Try-Section 'MongoDB' {
  Get-Service -Name MongoDB -ErrorAction SilentlyContinue | Select-Object Name, Status, StartType | Format-List
  'Porta 27017 escutando: ' + [bool](Get-NetTCPConnection -LocalPort 27017 -State Listen -ErrorAction SilentlyContinue)
}

Try-Section 'Processos do sistema' {
  Get-CimInstance Win32_Process | Where-Object { $_.Name -in 'node.exe','electron.exe' -and ($_.CommandLine -like '*local-server*' -or $_.CommandLine -like '*print-agent*') } |
    ForEach-Object { $age = if ($_.CreationDate) { [int]((Get-Date) - $_.CreationDate).TotalMinutes } else { '?' }; "PID $($_.ProcessId) $($_.Name) ha $age min  ->  " + ($_.CommandLine -replace '\s+',' ').Substring(0,[Math]::Min(150,$_.CommandLine.Length)) }
}

Try-Section 'Rede deste computador' {
  Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | Select-Object InterfaceAlias, IPAddress, PrefixOrigin | Format-Table -AutoSize
  Add-Line 'Perfil da rede (Public bloqueia os celulares):'
  Get-NetConnectionProfile -ErrorAction SilentlyContinue | Select-Object Name, InterfaceAlias, NetworkCategory | Format-Table -AutoSize
}

Try-Section 'Porta 3000 e Firewall' {
  $listen = Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue
  if ($listen) { $listen | Select-Object LocalAddress, LocalPort, OwningProcess | Format-Table -AutoSize } else { 'NADA escutando na porta 3000' }
  Get-NetFirewallRule -Direction Inbound -Enabled True -Action Allow -ErrorAction SilentlyContinue | ForEach-Object {
    $port = ($_ | Get-NetFirewallPortFilter -ErrorAction SilentlyContinue)
    if ($port.LocalPort -contains '3000') { "Regra: $($_.DisplayName)  perfis=$($_.Profile)  protocolo=$($port.Protocol)" }
  }
}

Try-Section 'Servidor responde?' {
  foreach ($path in '/api/health','/api/sync-status') {
    try { "$path -> " + ((Invoke-RestMethod -Uri ("http://127.0.0.1:3000" + $path) -TimeoutSec 4) | ConvertTo-Json -Compress) } catch { "$path -> FALHOU: $($_.Exception.Message)" }
  }
}

Try-Section 'Configuracao (so opcoes sem segredo)' {
  $envFile = Join-Path $ProjectRoot 'local-server\.env'
  if (-not (Test-Path $envFile)) { 'local-server\.env NAO existe'; return }
  $safe = 'HOST','PORT','COOKIE_SECURE','SYNC_ENABLED','SYNC_INTERVAL_MS','MONGODB_SERVER_SELECTION_TIMEOUT_MS','MONGODB_CONNECT_RETRIES','FOGAO_KITCHEN_PRINTER_IP','FOGAO_KITCHEN_PRINTER_PORT','FOGAO_CASHIER_PRINTER_NAME','FOGAO_PRINT_SIMULATION_MODE','LOCAL_APP_URL'
  $lines = Get-Content -LiteralPath $envFile
  foreach ($key in $safe) { $hit = $lines | Where-Object { $_ -match ('^' + $key + '=') } | Select-Object -First 1; if ($hit) { $hit } else { "$key=(nao definido)" } }
  'Segredos presentes (apenas sim/nao): ' + (($lines | Where-Object { $_ -match '^(APP_AUTH_SECRET|PRINT_AGENT_TOKEN|ONLINE_MONGODB_URI)=.+' } | ForEach-Object { ($_ -split '=')[0] }) -join ', ')
  $timeout = $lines | Where-Object { $_ -match '^MONGODB_SERVER_SELECTION_TIMEOUT_MS=3000' }
  if ($timeout) { 'ATENCAO: timeout do MongoDB ainda em 3000 (o novo padrao e 10000)' }
}

Try-Section 'Impressora da cozinha (conexao de teste, nao imprime)' {
  $envFile = Join-Path $ProjectRoot 'local-server\.env'
  $ip = '192.168.1.110'; $port = 9100
  if (Test-Path $envFile) {
    $l = Get-Content -LiteralPath $envFile
    $m = $l | Where-Object { $_ -match '^FOGAO_KITCHEN_PRINTER_IP=' } | Select-Object -First 1; if ($m) { $ip = ($m -split '=',2)[1].Trim() }
    $m = $l | Where-Object { $_ -match '^FOGAO_KITCHEN_PRINTER_PORT=' } | Select-Object -First 1; if ($m) { $port = [int](($m -split '=',2)[1].Trim()) }
  }
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $client = New-Object Net.Sockets.TcpClient
  $task = $client.ConnectAsync($ip, $port)
  if ($task.Wait(5000) -and $client.Connected) { "Conectou em ${ip}:${port} em $($watch.ElapsedMilliseconds) ms" } else { "NAO conectou em ${ip}:${port} em 5 s" }
  $client.Close()
}

foreach ($log in 'server-error.log','server.log','print-agent-error.log','print-agent.log') {
  $file = Join-Path $RuntimeDir $log
  Try-Section ("Ultimas linhas de $log") {
    if (Test-Path $file) { "(tamanho $([math]::Round((Get-Item $file).Length/1KB)) KB, alterado em $((Get-Item $file).LastWriteTime))"; Get-Content -LiteralPath $file -Tail 40 } else { 'arquivo nao existe' }
  }
}

$script:Out | Set-Content -LiteralPath $Report -Encoding UTF8
$script:Out | ForEach-Object { Write-Host $_ }
Write-Host ''
Write-Host "Relatorio salvo em: $Report" -ForegroundColor Green
Write-Host 'Envie esse arquivo. Ele nao contem senhas nem tokens; confira os logs no final antes de enviar.'
