# tools/check-stack-drift.ps1 -- Expanded Stack-Drift Watchdog (CLAUDE.md s8 / STACK_DRIFT_WATCHDOG.md)
# ASCII-only for PowerShell 5.1 compatibility.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path "$PSScriptRoot/..").Path
Set-Location $Root

$fail = 0

function Report-DriftHit {
  param(
    [string]$Rule,
    [object[]]$Hits
  )
  if ($Hits -and $Hits.Count -gt 0) {
    Write-Host ("FAIL [{0}]:" -f $Rule) -ForegroundColor Red
    foreach ($h in $Hits) {
      Write-Host ("  {0}:{1}: {2}" -f $h.Path, $h.LineNumber, $h.Line.Trim())
    }
    $script:fail = 1
  }
}

function Get-ScopedFiles {
  param(
    [string[]]$Paths,
    [string[]]$Patterns,
    [string[]]$ExcludeDirs = @('.git', '.venv', '.next', 'node_modules', 'dist', 'generated', '.terraform', '__pycache__')
  )
  $result = New-Object System.Collections.Generic.List[string]
  $queue = New-Object System.Collections.Generic.Queue[string]

  foreach ($p in $Paths) {
    if (-not (Test-Path -LiteralPath $p)) { continue }
    $item = Get-Item -LiteralPath $p
    if ($item.PSIsContainer) {
      $queue.Enqueue($item.FullName)
    } else {
      $result.Add($item.FullName)
    }
  }

  while ($queue.Count -gt 0) {
    $dir = $queue.Dequeue()
    foreach ($f in (Get-ChildItem -LiteralPath $dir -File -ErrorAction SilentlyContinue)) {
      foreach ($pat in $Patterns) {
        if ($f.Name -like $pat) {
          $result.Add($f.FullName)
          break
        }
      }
    }
    foreach ($sub in (Get-ChildItem -LiteralPath $dir -Directory -ErrorAction SilentlyContinue)) {
      if ($ExcludeDirs -notcontains $sub.Name) {
        $queue.Enqueue($sub.FullName)
      }
    }
  }
  return $result
}

# Cat 1: Unpinned GitHub Actions (@latest / @main)
$workflowFiles = Get-ScopedFiles -Paths @('.github\workflows') -Patterns @('*.yml', '*.yaml')
if ($workflowFiles.Count -gt 0) {
  Report-DriftHit 'cat1-unpinned-actions' ($workflowFiles | Select-String -Pattern 'uses:\s+.*@(latest|main)\b')
}

# Cat 1: Forbidden stack vendors in infra/ and services/
$infraFiles = Get-ScopedFiles -Paths @('infra') -Patterns @('*.tf', '*.tfvars', '*.yaml', '*.yml', '*.sh', '*.ps1')
if ($infraFiles.Count -gt 0) {
  Report-DriftHit 'cat1-alloydb' ($infraFiles | Select-String -Pattern '\balloydb\b')
}
$svcInfraFiles = Get-ScopedFiles -Paths @('services', 'infra') -Patterns @('*.ts', '*.tsx', '*.js', '*.py', '*.go', '*.tf', '*.yaml', '*.yml')
if ($svcInfraFiles.Count -gt 0) {
  Report-DriftHit 'cat1-warpstream' ($svcInfraFiles | Select-String -Pattern '\bwarpstream\b')
  Report-DriftHit 'cat1-quickwit' ($svcInfraFiles | Select-String -Pattern '\bquickwit\b')
}

# Cat 1: Banned framework/ORM dependencies in manifests
$manifests = Get-ScopedFiles -Paths @('package.json', 'pkg', 'services', 'libs', 'web', 'design-system', 'e2e', 'tools') -Patterns @('package.json', 'pyproject.toml')
if ($manifests.Count -gt 0) {
  Report-DriftHit 'cat1-banned-deps' ($manifests | Select-String -Pattern '"(express|jest|prisma|mongoose|langchain|langgraph|crewai|autogen|redux)"\s*:|(express|jest|prisma|mongoose|langchain|langgraph|crewai|autogen|redux)\s*(==|>=|~=)')
}
if (Test-Path -LiteralPath 'web\package.json') {
  Report-DriftHit 'cat1-next-15-pin' (Select-String -Path 'web\package.json' -Pattern '"next"\s*:\s*"[\^~]?15\.')
}

# Cat 2: Stale LLM API parameters in services
$gwSrcFiles = Get-ScopedFiles -Paths @('services\gateway\src') -Patterns @('*.ts', '*.tsx', '*.js')
if ($gwSrcFiles.Count -gt 0) {
  Report-DriftHit 'cat2-budget-tokens' ($gwSrcFiles | Select-String -Pattern '\bbudget_tokens\b')
}
$svcFiles = Get-ScopedFiles -Paths @('services') -Patterns @('*.ts', '*.tsx', '*.js', '*.py', '*.go')
if ($svcFiles.Count -gt 0) {
  Report-DriftHit 'cat2-stale-web-tools' ($svcFiles | Select-String -Pattern 'web_search_20250305|web_fetch_20250910')
}

# Cat 3: Provider SDK imports outside services/gateway/
$nonGwDirs = @()
foreach ($d in (Get-ChildItem -LiteralPath 'services' -Directory -ErrorAction SilentlyContinue)) {
  if ($d.Name -ne 'gateway') { $nonGwDirs += $d.FullName }
}
$nonGwFiles = Get-ScopedFiles -Paths $nonGwDirs -Patterns @('*.ts', '*.tsx', '*.js', '*.mjs', '*.py', '*.go') -ExcludeDirs @('.git', '.venv', '.next', 'node_modules', 'dist', 'generated', '__tests__')
if ($nonGwFiles.Count -gt 0) {
  Report-DriftHit 'cat3-sdk-outside-gateway' ($nonGwFiles | Select-String -Pattern '(from|import).*(@anthropic-ai/sdk|@google/genai|["'']openai["'']|["'']litellm["''])')
}

# Cat 4: Hook bypass, raw valid_time SQL outside libs/kg, client-supplied tenant_id in web API routes
$hookFiles = Get-ScopedFiles -Paths @('.github\workflows', 'scripts') -Patterns @('*.yml', '*.yaml', '*.sh', '*.ps1', '*.py')
if ($hookFiles.Count -gt 0) {
  Report-DriftHit 'cat4-no-verify' ($hookFiles | Select-String -Pattern '--no-verify\b')
}
$queryFiles = Get-ScopedFiles -Paths @('services', 'web\src') -Patterns @('*.ts', '*.tsx', '*.js', '*.py', '*.go', '*.sql')
if ($queryFiles.Count -gt 0) {
  Report-DriftHit 'cat4-raw-valid-time' ($queryFiles | Select-String -Pattern 'valid_time\s*@>')
}
$apiFiles = Get-ScopedFiles -Paths @('web\src\app\api') -Patterns @('*.ts', '*.tsx')
if ($apiFiles.Count -gt 0) {
  Report-DriftHit 'cat4-client-tenant-id' ($apiFiles | Select-String -Pattern '\b(body|reqBody|payload)\.(tenantId|tenant_id)\b')
}

if ($fail -ne 0) {
  Write-Host 'STACK DRIFT WATCHDOG: FAILED' -ForegroundColor Red
  exit 1
}

Write-Host 'stack-drift-watchdog: clean (Categories 1-4 passed).'
exit 0
