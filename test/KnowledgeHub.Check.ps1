# KnowledgeHub DB-free check: Python lint + tests, React tests + typecheck/build + lint,
# and no leftover SCAFFOLD: markers in product code. Run from any directory.
# Exit code 0 = all green. Used by .githooks/pre-commit and the knowledgehub-part skill.
[CmdletBinding()]
param()

$ErrorActionPreference = 'Continue'
$root = Resolve-Path (Join-Path $PSScriptRoot '..')
$py = Join-Path $root 'src/services/Blocks.KnowledgeHubService'
$web = Join-Path $root 'src/apps/Blocks.Web'
$failed = New-Object System.Collections.Generic.List[string]

function Invoke-Step([string]$name, [string]$dir, [scriptblock]$cmd) {
    Write-Host "==> $name" -ForegroundColor Cyan
    Push-Location $dir
    try {
        & $cmd
        if ($LASTEXITCODE -ne 0) { $failed.Add($name) }
    } finally {
        Pop-Location
    }
}

Invoke-Step 'python: ruff' $py { uv run ruff check }
Invoke-Step 'python: unittest' $py { uv run python -m unittest discover -s tests }
Invoke-Step 'web: vitest (knowledgehub)' $web { npx vitest run src/features/knowledgehub }
Invoke-Step 'web: build (tsc -b + vite)' $web { npm run build }
Invoke-Step 'web: eslint (knowledgehub)' $web { npx eslint src/features/knowledgehub }

# Scaffold hints (master design 9.1) are marked "SCAFFOLD:". A finished ticket has none.
Write-Host '==> scaffold markers' -ForegroundColor Cyan
$productDirs = @(
    (Join-Path $py 'src/knowledgehub'),
    (Join-Path $web 'src/features/knowledgehub')
)
$markers = Get-ChildItem -Path $productDirs -Recurse -File -Include *.py, *.ts, *.tsx |
    Where-Object { $_.Name -notmatch '\.test\.tsx?$' -and $_.FullName -notmatch '[\\/]test-utils[\\/]' } |
    Select-String -Pattern 'SCAFFOLD:' -SimpleMatch
if ($markers) {
    $markers | ForEach-Object { Write-Host ("  {0}:{1}: {2}" -f $_.Path, $_.LineNumber, $_.Line.Trim()) }
    $failed.Add('scaffold markers')
}

if ($failed.Count -gt 0) {
    Write-Host ("KnowledgeHub check FAILED: " + ($failed -join ', ')) -ForegroundColor Red
    exit 1
}
Write-Host 'KnowledgeHub check PASSED' -ForegroundColor Green
exit 0
