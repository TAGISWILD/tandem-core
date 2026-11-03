// Template for /install.ps1; placeholders are filled in by script.ts.
export const PS1 = String.raw`# Tandem CLI installer for Windows (PowerShell 5.1+):
#   irm __ORIGIN__/install.ps1 | iex
# Installs Node.js LTS with winget if needed, then the CLI from npm.
& {
  $ErrorActionPreference = 'Stop'
  $Package = '__PACKAGE__'
  $MinNode = __MIN_NODE__
  $AuthHost = '__HOST__'

  function Get-NodeMajor {
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) { return 0 }
    return [int](((& node --version) -replace '^v', '').Split('.')[0])
  }
  function Update-SessionPath {
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
  }

  Write-Host 'Installing the Tandem CLI' -ForegroundColor Cyan

  if ((Get-NodeMajor) -lt $MinNode) {
    if (Get-Command winget -ErrorAction SilentlyContinue) {
      Write-Host "Node.js $MinNode or newer is required. Installing Node.js LTS with winget..."
      winget install --id OpenJS.NodeJS.LTS --exact --source winget
      Update-SessionPath
    }
    if ((Get-NodeMajor) -lt $MinNode) {
      Write-Host "Node.js $MinNode or newer is required. Install it from https://nodejs.org, open a new terminal, and run this again." -ForegroundColor Red
      return
    }
  }

  Write-Host "Installing $Package from npm..."
  & npm install --global $Package
  if ($LASTEXITCODE -ne 0) {
    Write-Host "npm install failed (exit $LASTEXITCODE)." -ForegroundColor Red
    return
  }

  if ($AuthHost -ne 'tandem.ethiccode.in') {
    # Point the CLI at this server instead of production, now and in new terminals.
    [Environment]::SetEnvironmentVariable('TANDEM_AUTH_HOST', $AuthHost, 'User')
    $env:TANDEM_AUTH_HOST = $AuthHost
  }

  Write-Host ''
  Write-Host 'Tandem CLI installed.' -ForegroundColor Green
  Write-Host 'Next: run  tandem login  to sign in with GitHub.'
}
`;
