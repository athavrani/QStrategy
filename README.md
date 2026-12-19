# QStrategy repository

Two independent mobile apps, each with its own dependencies, tests, version, package id and release process.

| Folder | App | Market data / broker | Package id | Tags |
|---|---|---|---|---|
| [`Operator-Dhan/`](./Operator-Dhan) | QStrategy | Dhan | `com.qstrategy.app` | `v1.x.y` |
| [`Operator-Kite/`](./Operator-Kite) | KiteStrategy | Zerodha Kite | `com.kitestrategy.app` | `kite-v0.x.y` |

They share no code, storage or configuration. Work inside a folder:

```powershell
cd Operator-Dhan      # or Operator-Kite
npm install
npm run verify        # typecheck + secret scan + tests with coverage
npm run release       # build, version, tag, push and publish that app only
```

## `app.json` at the repository root is not an app

Installed QStrategy apps check for updates by reading
`https://raw.githubusercontent.com/athavrani/QStrategy/main/app.json`.
The app moved into `Operator-Dhan/`, so this root file is a small **update stub** (marked `"updateFeedStub": true`)
holding only the version, build number, release notes and download link. `Operator-Dhan/scripts/version-tool.js`
rewrites it on every Dhan version bump. **Do not delete or move it**, or installed QStrategy apps stop receiving updates.

Related rules that keep the two apps from interfering:

* QStrategy's update link is `releases/latest/download/QStrategy.apk`, so the repository's **latest release must stay a
  QStrategy release**. Kite releases are created with `make_latest=false`, and its release script checks this afterwards.
* Kite's updater follows the APK link written into `Operator-Kite/app.json` for each version, which points at its own tag.
* Each release script commits only its own folder.

## Not in git

`node_modules`, `android/` build output, APKs, coverage, and the local reference material for the Zerodha desktop app
(`Zerodha 1.1_12_Dec_2023*`, excluded through `.git/info/exclude`; it contains a hardcoded session token and must never
be committed).
