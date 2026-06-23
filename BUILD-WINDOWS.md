# Building the Hermes Desktop frontend on Windows

This documents the **reliable** way to rebuild the Electron desktop frontend
(`apps/desktop/dist`) on Windows. A direct `npm install && npm run build` at the
repo root often fails on Windows for two reasons documented below; this guide
walks through the workaround used successfully during development.

## When to use this guide

- You changed files under `apps/desktop/src/` and need the new code to load in
  the running Electron app.
- `npm install` at the repo root fails with `EBUSY` on `default_app.asar`.
- `node_modules/vite/package.json` is missing (the root install is corrupt).

## Why a direct build fails on Windows

1. **`electron.asar` file lock (EBUSY).** When the Electron desktop app is
   running (or Windows Search / Defender is indexing `node_modules`), the file
   `apps/desktop/node_modules/electron/dist/resources/default_app.asar` is
   locked. `npm install` tries to rename it while reinstalling electron and
   aborts with:
   ```
   npm error code EBUSY
   npm error syscall rename
   npm error path ...\electron\dist\resources\default_app.asar
   ```
   Even `--ignore-scripts` / `--omit=optional` do not help — npm still moves
   the existing folder.

2. **Corrupt root `node_modules`.** The root `node_modules/vite` can end up
   with only `dist/` and `types/` (no `package.json`, no `bin/`), so
   `node_modules/.bin/vite` is missing and the build cannot run. A fresh
   `npm install` is needed but is blocked by issue #1.

## The workaround: temporary build workspace

Because the locked `asar` lives under the project's own `node_modules`, the
cleanest fix is to install + build in a **copy of the source that has no
`node_modules`** (so there's nothing to lock), then copy the produced `dist`
back.

### Step 1 — stop everything holding the lock

```bat
:: Kill the running Electron + backend so nothing locks asar
taskkill /F /IM electron.exe /T
taskkill /F /IM python.exe /T

:: (Optional) pause Windows Search indexing if it's the locker
net stop WSearch
```

### Step 2 — copy source to a clean workspace (exclude node_modules / dist)

```powershell
$src = 'D:\Administrator\hanakovideoagent\hermes-agent-main'
$dst = 'D:\Administrator\hermes-build-ws2'
New-Item -ItemType Directory -Path $dst -Force | Out-Null
$exclude = @('node_modules', '.venv', '.git', 'dist')
Get-ChildItem -Path $src -Force |
  Where-Object { $exclude -notcontains $_.Name } |
  ForEach-Object { Copy-Item -Path $_.FullName -Destination $dst -Recurse -Force }
Remove-Item -Recurse -Force (Join-Path $dst 'apps\desktop\node_modules') -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force (Join-Path $dst 'apps\desktop\dist') -ErrorAction SilentlyContinue
```

### Step 3 — install + build in the workspace

```bat
cd D:\Administrator\hermes-build-ws2
npm install --no-audit --no-fund

:: The build needs a git ref for the install-stamp. Init a throwaway repo:
git init && git add -A && git -c user.email=build@local -c user.name=build commit -m build

:: Build the desktop workspace only
npm run build -w apps/desktop
```

This produces `D:\Administrator\hermes-build-ws2\apps\desktop\dist`.

### Step 4 — copy the built `dist` back to the real project

```powershell
$src = 'D:\Administrator\hermes-build-ws2\apps\desktop\dist'
$dst = 'D:\Administrator\hanakovideoagent\hermes-agent-main\apps\desktop\dist'
if (Test-Path $dst) { Remove-Item -Recurse -Force $dst }
Copy-Item -Path $src -Destination $dst -Recurse -Force
```

### Step 5 — relaunch Electron

```bat
cd D:\Administrator\hanakovideoagent\hermes-agent-main\apps\desktop
npx electron .
```

## Syncing only changed files (incremental)

If you only edited a few source files since the last full build, skip the full
copy in Step 2 and just sync the changed files before re-running the build:

```powershell
$src = 'D:\Administrator\hanakovideoagent\hermes-agent-main'
$dst = 'D:\Administrator\hermes-build-ws2'
$files = @(
  'apps\desktop\src\app\settings\constants.ts',
  'apps\desktop\src\hermes.ts'
  # ...add your changed files
)
foreach ($f in $files) {
  Copy-Item -Path (Join-Path $src $f) -Destination (Join-Path $dst $f) -Force
}
```

Then re-run Step 3 (just `npm run build -w apps/desktop` — no need to reinstall)
and Step 4.

## Verifying the build

After copying `dist` back, confirm the served bundle is fresh:

```powershell
# The served index.html should reference the new hashed JS bundle
Select-String -Path 'D:\Administrator\hanakovideoagent\hermes-agent-main\apps\desktop\dist\index.html' -Pattern 'assets/index-[^"]+\.js'
```

The hash in the filename should match the one printed at the end of the build
(e.g. `dist/assets/index-CX-CSaOO.js`).

## Restart Windows Search afterwards

If you stopped `WSearch` in Step 1, restart it so search/indexing resumes:

```bat
net start WSearch
```
