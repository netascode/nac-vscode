# Contributing

## Layout

- `src/client/`: the extension, which starts the language server and shows its state. `extension.ts` is shared by the desktop (`main.ts`) and the browser (`web.ts`), which give it what differs (`host.ts`)
- `src/server/`: the TypeScript language server (YAML text, cursor paths, NAC files, launch, LSP features, the utils provider client). `server.ts` is shared by the desktop (`main.ts`, Node.js) and the browser (`web/server.ts`, a web worker, with nac-vscode serve on Pyodide in `web/pyodide-worker.ts`), which give it what differs (`host.ts`); files are read through `fs.ts`, in memory in the browser. `signatures.ts` has the template functions of the utils provider, with their parameters; update it when the provider's `hclTemplateFunctions` change
- `src/web/`: what stands in for Node.js in the browser build (`process`, `node:fs`, `node:url`)
- `python/`: `nac-vscode serve`, the Python side (schema lookups and validation with nac-validate)
- `syntaxes/`: the grammar of `*.yaml.tftpl` templates
- `snippets/`: the snippets of module calls and template directives
- `media/walkthrough/`: the pages of the getting-started walkthrough
- `proto/`: the Terraform plugin protocol (`tfplugin6.proto`), for calling the utils provider
- `scripts/bundle-python.sh`: vendors nac-vscode and nac-validate into `bundled/` for the `.vsix`
- `test/`: unit tests, an end-to-end test over LSP on the NX-OS example (`test/fixtures/nxos`), and a test of the extension in VS Code for the Web (`test/web`)

## Development

```bash
npm install
npm test
npm run e2e
npm run lint
```

`npm run e2e` runs on copies of the NX-OS module and example at fixed commits, in `test/fixtures/nxos` (its README says how to update them); `npm run e2e -- <module> <data>` runs it on other checkouts. `npm run lint` checks the TypeScript and JSON files with [Biome](https://biomejs.dev); `npm run format` fixes what it can.

```bash
cd python
uv run pytest
```

The Python side uses nac-validate from PyPI. To try it with changes of a nac-validate checkout: `uv run --with-editable ../../tools/nac-validate pytest`.

`npm run test:web` runs the extension in VS Code for the Web, in a headless Chromium ([@vscode/test-web](https://github.com/microsoft/vscode-test-web)), on a copy of the NX-OS fixtures: it needs `npm run bundle-python` first, as the browser build loads the bundled nac-validate (`dist/web/python.json`). To try the browser build by hand: `npx @vscode/test-web --extensionDevelopmentPath=. test/fixtures/nxos`. The browser build can't import Node.js modules: esbuild fails on them (`scripts/bundle.sh`), so code shared with the desktop reads files with `fs.ts` and takes programs from the host.

`NAC_UTILS_PROVIDER` set to a `terraform-provider-utils` binary also runs the tests that render with it. `node out/test/download-provider.js <dir>` (after `npm run compile`) downloads the version the test expects and prints its path, as CI does.

The scripts in `scripts/` are bash; on Windows, run them with Git Bash, and set it as npm's script shell: `npm config set script-shell "C:\Program Files\Git\bin\bash.exe"`.

[pre-commit](https://pre-commit.com) runs Biome, ruff, ty, bandit and the license header check before each commit:

```bash
pre-commit install
```

Each TypeScript, Python and shell file starts with the SPDX license identifier and copyright notice; `./scripts/license-headers.sh --fix` adds them.

Press F5 in VS Code to run the extension on the NX-OS fixtures. F5 first runs `npm run build`: `tsc` into `out/` (the tests), then esbuild into `dist/` (what the extension runs). In a checkout, the extension starts the Python server from `python/`, with `uvx --from python` or `uv run`; uv rebuilds it when its source changes (`cache-keys` in `python/pyproject.toml`). After changing it, run **Developer: Reload Window** in the Extension Development Host.

## Packaging

`npm run package` builds the extension, bundles nac-validate and builds the `.vsix` of the extension `netascode.nac` (`publisher` and `name` in `package.json`; it can't change once published). `NAC_VALIDATE` selects the nac-validate to bundle: a version, or a path such as a nac-validate checkout. By default it's the newest release that `python/pyproject.toml` allows.

## Changelog

Add a line for each change users notice to the `## Unreleased` section of `CHANGELOG.md`.

## Releasing

1. Set `version` in `package.json` (and `package-lock.json`, with `npm version <version> --no-git-tag-version`).
2. Rename `## Unreleased` in `CHANGELOG.md` to `## <version>`.
3. Check that `NAC_VALIDATE` in `.github/workflows/release.yml` is the nac-validate release to bundle.
4. Commit, then push the tag `v<version>`.

The release workflow runs the tests, checks that the tag matches `package.json` and that `CHANGELOG.md` has a section for the version, then publishes the `.vsix` to the Visual Studio Marketplace and Open VSX, and creates a GitHub release with the section as its notes. It publishes to Open VSX first, so a publishing failure there stops the release before it is on the Marketplace, and it skips a store that already has the version, so a failed release can be rerun.

Before the first release, set up once:

- **Marketplace:** the publisher `netascode` (marketplace.visualstudio.com/manage), with a Trusted Publishing policy: repository owner `netascode`, repository `nac-vscode`, workflow `release.yml`, environment `marketplace`. The workflow then publishes with its GitHub OIDC token; the Marketplace no longer accepts global personal access tokens.
- **Open VSX:** an account at open-vsx.org that has signed the Eclipse publisher agreement, and the namespace `netascode` (`npx ovsx create-namespace netascode -p <token>`), verified through an issue at [EclipseFdn/open-vsx.org](https://github.com/EclipseFdn/open-vsx.org/issues). Trusted publishing needs a verified namespace. The namespace has a trusted publisher with the same repository, workflow and environment as the Marketplace policy, so it needs no access token either.
- **GitHub:** the environment `marketplace` (**Settings › Environments**), which needs no secrets. Limit it to tags `v*`, and add required reviewers if a release should need approval; otherwise anyone who can push a tag publishes.

