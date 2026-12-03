$ErrorActionPreference = 'Stop'

$SourceRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoUrl = 'https://github.com/ashishjha-ai/MeetMind.git'
$DefaultClonePath = Join-Path $env:USERPROFILE 'source\MeetMind'
$ClonePath = Read-Host "Local clone folder [$DefaultClonePath]"
if ([string]::IsNullOrWhiteSpace($ClonePath)) { $ClonePath = $DefaultClonePath }

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    throw 'Git is not installed. Install Git for Windows from https://git-scm.com/download/win and run this script again.'
}

if (Test-Path (Join-Path $ClonePath '.git')) {
    $origin = git -C $ClonePath remote get-url origin
    if ($origin -ne $RepoUrl) { throw "The selected folder is a Git repository, but its origin is not $RepoUrl" }
    git -C $ClonePath pull --rebase origin main
    if ($LASTEXITCODE -ne 0) { throw 'Could not update the local clone. Resolve the Git issue, then run the script again.' }
} elseif (Test-Path $ClonePath) {
    throw "The destination already exists and is not a Git clone: $ClonePath"
} else {
    $parent = Split-Path -Parent $ClonePath
    New-Item -ItemType Directory -Force -Path $parent | Out-Null
    git clone $RepoUrl $ClonePath
    if ($LASTEXITCODE -ne 0) { throw 'Git clone failed. Check your internet connection and GitHub access.' }
}

# Copy project source while excluding local-only, generated, and secret files.
$excludeDirs = @('.git', 'node_modules', 'dist', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', 'coverage')
$excludeFiles = @('.env', '*.pyc', '*.pyo', '*.log')
$copyArgs = @($SourceRoot, $ClonePath, '/E', '/XD') + $excludeDirs + @('/XF') + $excludeFiles + @('/R:2', '/W:1', '/NFL', '/NDL', '/NP')
& robocopy @copyArgs
if ($LASTEXITCODE -ge 8) { throw "File copy failed (robocopy exit code $LASTEXITCODE)." }

# Safety check: a local server/.env must never be committed.
$localEnv = Join-Path $ClonePath 'server\.env'
if (Test-Path $localEnv) { Remove-Item -Force $localEnv }

git -C $ClonePath add -A
if ($LASTEXITCODE -ne 0) { throw 'git add failed.' }
$status = git -C $ClonePath status --porcelain
if ([string]::IsNullOrWhiteSpace(($status -join ''))) {
    Write-Host 'No source changes to commit. The repository is already up to date.' -ForegroundColor Yellow
    exit 0
}

git -C $ClonePath commit -m 'feat: add MeetMind source, tests, and website'
if ($LASTEXITCODE -ne 0) { throw 'git commit failed. Check your Git identity configuration.' }
git -C $ClonePath push origin main
if ($LASTEXITCODE -ne 0) { throw 'git push failed. Authenticate with GitHub and retry.' }

Write-Host "MeetMind source pushed successfully: https://github.com/ashishjha-ai/MeetMind" -ForegroundColor Green
