# Contributing

## Layout

- `src/client/`: the extension, which starts the language server and shows its state
- `src/server/`: the TypeScript language server (YAML text, cursor paths, NAC files, launch, LSP features, the utils provider client)
- `python/`: `nac-vscode serve`, the Python side (schema lookups and validation with nac-validate)
- `syntaxes/`: the grammar of `*.yaml.tftpl` templates
- `proto/`: the Terraform plugin protocol (`tfplugin6.proto`), for calling the utils provider
- `scripts/bundle-python.sh`: vendors nac-vscode and nac-validate into `bundled/` for the `.vsix`
- `test/`: unit tests, and an end-to-end test over LSP on the NX-OS example (`test/fixtures/nxos`)
- `docs/architecture.md`: how the extension is built, and why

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

`NAC_UTILS_PROVIDER` set to a `terraform-provider-utils` binary also runs the tests that render with it. `node out/test/download-provider.js <dir>` (after `npm run compile`) downloads the version the test expects and prints its path, as CI does.

The scripts in `scripts/` are bash; on Windows, run them with Git Bash, and set it as npm's script shell: `npm config set script-shell "C:\Program Files\Git\bin\bash.exe"`.

[pre-commit](https://pre-commit.com) runs Biome, ruff, ty, bandit and the license header check before each commit:

```bash
pre-commit install
```

Each TypeScript, Python and shell file starts with the SPDX license identifier and copyright notice; `./scripts/license-headers.sh --fix` adds them.

Press F5 in VS Code to run the extension on the NX-OS fixtures. F5 first runs `npm run build`: `tsc` into `out/` (the tests), then esbuild into `dist/` (what the extension runs).

## Packaging

`npm run package` builds the extension, bundles nac-validate and builds the `.vsix` of the extension `netascode.nac` (`publisher` and `name` in `package.json`; it can't change once published). `NAC_VALIDATE` selects the nac-validate to bundle: a version, or a path such as a nac-validate checkout. By default it's the newest release that `python/pyproject.toml` allows.

## Changelog

Add a line for each change users notice to the `## Unreleased` section of `CHANGELOG.md`.

## Releasing

1. Set `version` in `package.json` (and `package-lock.json`, with `npm version <version> --no-git-tag-version`).
2. Rename `## Unreleased` in `CHANGELOG.md` to `## <version>`.
3. Check that `NAC_VALIDATE` in `.github/workflows/release.yml` is the nac-validate release to bundle.
4. Commit, then push the tag `v<version>`.

The release workflow runs the tests, checks that the tag matches `package.json` and that `CHANGELOG.md` has a section for the version, then publishes the `.vsix` to the Visual Studio Marketplace and Open VSX, and creates a GitHub release with the section as its notes. It needs:

- On the Visual Studio Marketplace, a Trusted Publishing policy of the publisher `netascode` (marketplace.visualstudio.com/manage, **Trusted Publishing**): repository owner `netascode`, repository `nac-vscode`, workflow `release.yml`, environment `marketplace`. The workflow then publishes with its GitHub OIDC token; the Marketplace no longer accepts global personal access tokens.
- The secret `OVSX_PAT`, an Open VSX access token, in the `marketplace` environment.

