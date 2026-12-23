# Network as Code for VS Code: guide

How the extension finds projects, data and schemas, and the details of each feature. The [README](README.md) gives the overview.

## Projects

The extension looks for Network as Code projects anywhere in the workspace, and checks each one on its own. A directory is a project if:
- **Terraform:** one of its `.tf` or `.tofu` files calls a NAC module. That's a module whose source is in the `netascode` namespace (`netascode/nac-nxos/nxos`, or a netascode repository on GitHub), a local module with a NAC schema (`nac/schema.yaml`), or any module call that sets `yaml_directories`, `yaml_files`, `template_directories` or `template_files`, as forks and private registries do. A NAC module installed by `terraform init` counts too.
- **nac-validate:** it has nac-validate's own files: `.schema.yaml`, `.rules/`, `nac/bundles/` or `nac/overrides.yaml`.

If a workspace folder has no such project, the folder itself is one if it has NAC files (`nac.files`) or templates, or `nac.schemaPath` is set.

Each project has its own nac-validate server, data and status. The status bar shows the project of the active file; with several projects, its name follows the status, and each project logs to its own output channel. A project inside another project's directory, such as a module's `examples/`, belongs to the outer project.

With several projects, a project's server starts once you open one of its files, or click **Not started** under it in the Projects view. Until then, the extension doesn't check its files. This keeps a workspace with many repositories, each with its own examples and test fixtures, from starting dozens of servers. A single project starts right away.

Errors such as a missing schema pop up only for projects you're working in: the only project, or one with a file open. The others show their errors in the status bar and the Projects view. **Don't Show Again** silences a project's pop-ups for the workspace. It's offered in a workspace with several projects, and in any workspace when a project has no schema, such as a project of an architecture whose module has none yet, or of an Ansible collection: Red Hat YAML still checks its files with its own schema (see [With Red Hat YAML](#with-red-hat-yaml)). To ignore directories altogether, such as test fixtures, list them in `nac.projects.exclude`, for example `**/tests/fixtures/**`.

In a workspace without a project, for example a Terraform repository that calls no NAC module, the extension starts nothing and stays out of the status bar. It starts as soon as a project appears.

## Which files are data

The extension merges the same files Terraform reads:
1. The files in the module call's `yaml_directories`.
2. Then the files in its `yaml_files`.

Files are merged in the same order as Terraform does. Templates (`.tftpl`) in these paths are never data: they are templates, see [Where templates are](#where-templates-are). Paths that don't exist are skipped and listed in the status bar tooltip. If the module call names no data that exists, or there is no module call, the extension uses every NAC file in the project's directory, except those in hidden directories such as `.terraform`.

A YAML file counts as a NAC file if any of these holds:
- its root key is one of the schema's root keys (for example `nxos:`);
- it matches `nac.files` (by default `**/*.nac.{yaml,yml}`) and has no other root key yet, as in a new file;
- it's one of the module call's data files.

The extension leaves other YAML files alone, including NAC files of another architecture than the schema's, such as `apic:` files next to `nxos:` files.

For files you have open, the extension uses the text in the editor, saved or not. A file that doesn't parse keeps its last version that parsed in the merged data. Changes on disk are picked up for files that aren't open.

## Schema and nac-validate version

The schema is found the same way nac-validate finds it, in this order:
1. `.schema.yaml` in the project.
2. Bundles in `nac/bundles/`.
3. The module that `terraform init` or `tofu init` installed. For a local `source`, init doesn't copy the module: `.terraform/modules/modules.json` points to its folder, and the schema and rules are read from there.

To set the schema and rules yourself, use `nac.schemaPath` and `nac.rulesPaths`.

### Before the module is installed

The extension uses the schema of the module call in your `.tf` or `.tofu` files:
- **Local `source`** (for example `../terraform-nxos-nac-nxos`): read from that folder.
- **Registry `source`** (for example `netascode/nac-nxos/nxos`, or `registry.opentofu.org/...`): downloaded from the Terraform Registry. The version is the one `terraform init` would install, the highest the `version` constraint allows.

Some versions of the NAC modules, and some modules, have no schema yet. The extension then says so, rather than suggesting `terraform init`, which wouldn't bring one either.

Only the schema, the manifest, the defaults and `versions.tf` are downloaded. The rules are Python code, so they're used only once the module is installed. Downloads are kept, so they also work offline later. `nac.schema.download` turns downloading off.

Older releases of the NAC modules have no schema. For such a version, the extension uses the schema of the nearest higher release that has one, the closest data model, or, while no release has one yet, the schema of the module's `main` branch (fetched again once a day). Its data model may differ from your version's, so its errors are shown as warnings, and the status bar names the version the schema is of. This schema only helps while you edit: the `nac-validate` task (see [Validating with the nac-validate CLI](#validating-with-the-nac-validate-cli)) still runs without a schema, as your CI pipeline does for this version, so its result matches CI. `nac.schema.nearest` turns this off.

### Which nac-validate runs

The module's `nac/manifest.yaml` names the nac-validate version the module was tested with: the installed module's, or before `terraform init`, that of the local or downloaded module. Like the `nac` CLI, the extension then runs the latest release compatible with it: that version or newer, below the next major version (the next minor version for 0.x). For a module tested with 2.1.0 that's `>=2.1.0,<3`. The extension needs 2.3.0 or later, so it runs `>=2.3.0,<3`. It uses the first of these that starts:
1. `nac.server.command`, if set.
2. `uvx` with the latest compatible release, if uv is installed and one is 2.3.0 or later.
3. `nac-vscode` of the active Python environment: the one the Python extension selected for the project, such as a `.venv` where you installed nac-vscode. Trusted workspaces only.
4. `nac-vscode` on `PATH`.
5. The nac-validate bundled with the extension, with the active Python environment's Python if it's 3.11 or later, else a Python 3.11 or later from `PATH`.
6. The nac-validate bundled with the extension on WebAssembly ([Pyodide](https://pyodide.org)), with the Node.js of VS Code, if there's no uv and no Python 3.11 or later. It needs nothing installed and works offline, but it starts about a second later and checks take about twice as long, so the status bar shows a warning that suggests installing uv. `nac.server.webAssembly` turns it off (`never`), or uses it instead of the others (`always`), e.g. to try it.

The Python extension is optional. When you select another Python environment, the servers restart.

## After `terraform init`

There's no need to restart anything after `terraform init` or `tofu init`. When init finishes, the extension restarts the project's server once and switches to:
- the installed module's schema and rules, instead of the downloaded schema;
- the latest nac-validate release compatible with the version the module was tested with;
- the installed utils provider, for rendering templates.

It also restarts when you save a `.tf` or `.tofu` file with a change that matters, such as another module version or other `yaml_directories` or `yaml_files`. If a module call's `source` changes to or from a local path, the module installed before stays in use until init runs again, as it does for `terraform plan`. The status bar then shows a warning that names the module. This also works with `TF_DATA_DIR`, and when `.terraform` is excluded in `files.watcherExclude`.

## Effective values

The data files are merged in the order the **Data** group of the Projects view shows: maps are merged key by key, a scalar of a map is replaced by the value of a later file, and list items are merged when they have no conflicting values. Items that do conflict, e.g. the same device with two URLs, stay two items, which nac-validate reports as duplicates.

When a key is set in more than one file, its hover says which value is kept, and links to the files whose values it overrides. When a map or list item is merged from several files, the hover lists them. When a value equals its default, the hover says the key can be left out.

**NAC: Show Effective Value**, in the editor's context menu, opens the merged value of the key at the cursor, or of the map the cursor is in, beside the editor. Its header lists the files that set it. Keys that aren't set get their default, marked `# default`. Defaults come from the module's `defaults.yaml`, overridden by the `defaults` of your data. The defaults of a device's configuration also apply to the configuration of `global`, device groups and templates. To keep the document short, defaults are only filled into maps the data has: the defaults of a map you don't configure aren't shown. The document follows changes to the data.

The hover of a map's first line lists the defaults of the keys the map doesn't set: of a key such as `system:`, or of a list item's first key such as `- name: LEAF1`. A key another data file sets isn't listed. With `nac.inlayHints.defaults`, they also show as inlay hints at the end of that line, e.g. `mtu: 1500, hostname: switch` after `system:`, with three at most and the rest in the tooltip. `editor.inlayHints.enabled` turns all inlay hints on or off, or shows them only while you hold **Ctrl+Alt** (**Ctrl+Option** on macOS).

The effective value is that of the merged data. It doesn't include what rendering adds for each device: the configuration of `global`, device groups, template instances and templates. For that, open the device's rendered configuration (**NAC: Render Device Configuration**).

## Go to Symbol in Workspace

**Ctrl+T** (**Cmd+T** on macOS) searches the named list items of all data files: devices, device groups, VRFs, interfaces and other items, named like in the outline by their primary key, or by `name` or `id` where the schema has none. Each result shows the keys and items it's in, e.g. `devices › LEAF1 › configuration › interfaces › ethernets`. The search matches the characters of a name in order, so `lf1` finds `LEAF1`.

## Code lenses

Above each item that other data can refer to by name, such as a template or a VRF, a code lens counts its references once all data files are merged. Click it to see them. An item with **0 references** is defined but unused. Lenses only show for kinds the data refers to somewhere: where the schema doesn't make a field a reference, such as the device names of a device group, every count would be 0. The schema decides what a reference is (`ref_name` on a list, `ref` on the fields that name its items), so with a schema that declares none, as some module releases do, there are no reference lenses.

Above each device, **Render configuration** opens its rendered configuration, when templates are rendered with the utils provider. At the top of a template, a code lens says how many devices it applies to; click it to pick one to render.

`nac.codeLens.enabled` turns them off, and `editor.codeLens` turns all code lenses on and off.

## Completion of new list items

In a new list item (`- `), completion offers its primary key first and preselected. Below it, an entry such as **name, url** inserts all the item's required keys at once, each a tab stop: press **Tab** to go from one value to the next. A required list starts with its first item, and a required map with an indented line.

## Semantic highlighting

Values that refer to an item by name, such as the templates of a device group or the `use_vrf` of a server, are highlighted like variables, so they look different from other strings. The token type is `nacReference`; to give it a color of its own, add it to `editor.semanticTokenColorCustomizations`, e.g. `"rules": {"nacReference": "#4FC1FF"}`. Like the reference lenses, it needs a schema that declares references. It also needs a theme with semantic highlighting, which the default themes have, and `editor.semanticHighlighting.enabled`.

## Projects view

The **Network as Code** view in the Explorer shows each project as its server sees it:
- the NAC module calls, and which nac-validate runs and how it was started;
- **Schema:** where it comes from, and a browser of its keys. Expand a key for what it holds, with its type, whether it's required, allowed values and primary key; hover for the default, limits and more, like in a data file, or open **Schema Details** below the view to keep them in sight for the selected key. The place templates render into is marked. The buttons copy a key's data path (`nxos.devices[].configuration`), open the key's page of the documentation, and open the schema file;
- **Data:** the data files in the order they're merged, with paths the module call names that don't exist, and files that don't parse;
- **Templates:** each template, which expands to the devices it applies to;
- **Devices:** click a device, or its preview button, to open its rendered configuration;
- the rules, whether templates are rendered, and anything the status bar warns about.

The buttons on a project restart its server and open its output. The view only shows in workspaces with a project.

**NAC: Reveal in Schema**, in the editor's context menu, selects the schema's place of the key or value at the cursor, in a data file or a template. **NAC: Find in Schema**, also the search button of the view, searches every key of the schema by name or path, and selects the one you pick.

## Templates

### Where templates are

A file template (`type: file` in `templates`) names its file with `file`, relative to the project's directory, such as `templates/underlay_ospf.yaml.tftpl`. Where the module finds these files depends on its release:
- **Newer releases:** templates go in `yaml_directories` or `yaml_files`, next to the data, and their names must end in `.tftpl`. In a directory, the `.tftpl` files are templates and the `.yaml` and `.yml` files are data:

  ```hcl
  yaml_directories = ["data/", "templates/"]
  ```

- **Earlier releases:** templates go in `template_directories` or `template_files`, where every file is a template:

  ```hcl
  yaml_directories     = ["data/"]
  template_directories = ["templates/"]
  ```

The extension reads templates from both, so a project works whichever its module release uses. The editor treats files ending in `.yaml.tftpl` or `.yml.tftpl` as templates.

### Checks

The extension checks a template before rendering it:
- **Directives** are turned into blank lines, so positions don't move.
- **Interpolations** are turned into a placeholder that any field accepting a template variable takes.
- **Loops:** the body of a loop is checked once.
- **Ifs:** keys may repeat in different branches of an `if`.

An interpolation in a field that takes no variables is a warning, as what it renders to isn't known. Some parts aren't checked: keys made by interpolations (`${name}:`), YAML made by functions (`indent()`, `jsonencode()`), and directives in the middle of a line.

Templates render into the part of the schema that the module's `nac/manifest.yaml` names (`templates.file.root`), by default the configuration of a device.

Inside `${ }` and `%{ }`, completion offers the variables of the devices a template applies to, the names the template's `%{ set }` directives set, `GLOBAL`, `DEVICE`, `DEVICES` and `ITEMS` (from utils provider 2.7.0: the items of the template instances of each template, e.g. `ITEMS.network[0].variables.vlan_id`), and the functions of the utils provider. While you type a function's arguments, signature help shows its parameters and their types, with the current one highlighted, e.g. `join(separator: string, lists...: list of string)`. The hover of a function shows the same and what the function does.

### Rendering with the utils provider

If `terraform init` or `tofu init` has installed the utils provider (`.terraform/providers/.../netascode/utils/`), the extension also renders each template for every device it applies to. It does this with the provider's `render_device_configs` function, as the module does during `terraform plan`. As a result:
- **Errors in expressions** show at their line and column.
- **Values out of range:** an interpolation whose rendered value breaks the schema is an error at its key, naming the devices.
- **Fewer warnings:** the warning that an interpolation can't be checked goes away.
- **Devices that don't render:** if the provider can't render a device for a reason outside the template, such as an error in the data or a template file it isn't given, a warning on the template's first line names the devices and gives the provider's error. Its interpolations stay unchecked for those devices.

This needs no setting. The provider is a program from the workspace, so it only runs in a trusted workspace. If you build the provider yourself and Terraform uses it through `dev_overrides`, init doesn't install it: set `nac.render.providerPath` to the binary, so the extension renders with it too.

Before `terraform init`, the provider can be downloaded instead: turn on `nac.render.download`. The extension then downloads, from the Terraform Registry, the version the lock file pins, or else the highest that the `required_providers` of the module and the project allow. It checks the download like Terraform does:
1. The SHA-256 of the zip must match the registry's.
2. It must also match the entry in the `SHA256SUMS` file, whose signature is checked with the registry's key for netascode.
3. If there is a lock file, it must match one of its `zh:` hashes.

The provider is kept in the extension's storage, one copy per version.

### Preview

**NAC: Render Device Configuration** is also the preview button in a template's editor. It opens a device's configuration, as the provider renders it, in a read-only document beside the editor. When you start it from a template, the devices that template applies to are listed first. The preview follows unsaved changes to the data and the templates.

## Validating with the nac-validate CLI

The checks as you type use the extension's own nac-validate server. To check a project exactly as CI does, run the task **nac-validate: validate \<project\>** (**Terminal › Run Task**, or **NAC: Validate with nac-validate**, also a button on each project in the Projects view). It runs the nac-validate command line in a terminal:
- **Version:** the latest release compatible with the one the module was tested with, with `uvx`, as the `nac` CLI runs it. Without uv, or if the manifest names no version: `nac-validate` of the active Python environment (trusted workspaces only), then on `PATH`, then the latest with `uvx`.
- **Schema and rules:** found like the extension finds them (`--artifacts`). With `nac.schemaPath`, that schema and `nac.rulesPaths`; before `terraform init`, the module's schema, and its rules if the module is local. The rules always run, whatever `nac.rules.enabled` says.
- **Data:** the `yaml_directories`, `yaml_files`, `template_directories` and `template_files` of the module calls. nac-validate checks the `.tftpl` files among them as templates, also those in `yaml_directories`.

Errors and warnings that name a file go to the Problems panel, with the source "nac-validate CLI": schema errors at the top of their file, template findings at their line. Rule violations name a place in the data, not a file, so they're only in the terminal. To change the command, configure the task in `tasks.json` (`"type": "nac"`, `"project": "<project>"`).

## Snippets

| Prefix | In | Inserts |
|---|---|---|
| `nac-module` | `.tf`, `.tofu` | A NAC module call with a data directory; pick the module from the list |
| `nac-module-templates` | `.tf`, `.tofu` | An NX-OS module call with data and templates in `yaml_directories` |
| `nac-module-template-directories` | `.tf`, `.tofu` | A module call with `template_directories` |
| `for` | templates | `%{ for item in items }` … `%{ endfor }` |
| `for-devices` | templates | A loop over the devices of a device group, from `GLOBAL.devices` |
| `if`, `if-else` | templates | `%{ if condition }` … `%{ endif }`, with an `%{ else }` branch |
| `if-set` | templates | Lines only if an optional variable is set: `%{ if try(variable, null) != null }` |
| `set` | templates | `%{ set name = expression }`, a name for the value of an expression (utils provider 2.7.0) |
| `var`, `try` | templates | `${variable}`, and `${try(variable, default)}` for an optional variable |

VS Code gives `.tf` and `.tofu` files a language only with the [HashiCorp Terraform](https://marketplace.visualstudio.com/items?itemName=HashiCorp.terraform) or the [OpenTofu](https://open-vsx.org/extension/OpenTofu/vscode-opentofu) extension, so the module call snippets need one of them. Data files have no snippets: completion offers their keys, required ones first.

## With Red Hat YAML

Red Hat YAML applies the Network as Code JSON Schema from SchemaStore to `*.nac.yaml` files, as well as any schema `yaml.schemas` maps to them. With both extensions installed, every error, completion and hover would show twice. To prevent that, this extension takes over the schema checks of the files it checks itself: those of a project whose root key is one of the project's schema's root keys. Red Hat YAML then sees no schema for them, and still formats them and checks their YAML syntax.

Other files keep Red Hat YAML's schema. For example, the files of an architecture whose module doesn't publish a schema yet are still checked against the JSON Schema. A `# yaml-language-server: $schema=...` comment in a file still selects that schema in Red Hat YAML.

The extension also lists the `!env` and `!vault` tags in Red Hat YAML's `yaml.customTags` by default, so they aren't reported as unknown tags. If you set `yaml.customTags` yourself, add `!env scalar` and `!vault scalar` to it.

The first time a workspace opens, files opened before the extension has started may still show Red Hat YAML's errors until they are edited. The extension remembers its root keys for the next start.

## In the browser

In [vscode.dev](https://vscode.dev), [github.dev](https://github.dev) and the GitLab Web IDE, extensions run in a web worker of the browser: there is no Node.js, no program can run, and the files aren't on a disk. The extension runs there with what the browser has:

- **nac-validate** is the bundled one, on WebAssembly ([Pyodide](https://pyodide.org)) in a worker of its own. The first start downloads its runtime and the bundled packages, about 17 MB (less where the server compresses them), which the browser usually caches. Checks take about twice as long as with CPython; small edits are as fast. uv, Python, `nac.server.command` and `nac.server.webAssembly` don't apply.
- **The files** are read from the workspace into memory when a project starts, and kept up to date as they change: its `.tf`, `.tofu`, `.yaml`, `.yml`, `.tftpl` and `.py` files, up to 10,000 files and 50 MB per workspace folder, without `.git`, `node_modules` and `.terraform`. A schema or rules set with `nac.schemaPath` or `nac.rulesPaths`, and local modules, may be elsewhere in the workspace.
- **The schema** is found as on the desktop: `nac.schemaPath`, a local module, nac-validate's `.schema.yaml`, `nac/bundles` and `nac/overrides.yaml`. For a module of the Terraform Registry, which browsers can't read, it comes from the module's GitHub repository: the registry requires the repository of `<namespace>/<name>/<provider>` to be `<namespace>/terraform-<provider>-<name>`, with a tag `v<version>` for each version. An exact version needs only that tag. A version range, and the nearest higher release for a version without a schema (`nac.schema.nearest`), list the tags with the GitHub API, which allows 60 requests an hour without signing in; when it refuses, the schema of the `main` branch is used. Downloaded schemas are kept for the session. As on the desktop before `terraform init`, the module's rules are not used.
- **Rules** of the repository run as on the desktop, in a trusted workspace with `nac.rules.enabled`, in the browser's WebAssembly sandbox.

These don't run in the browser; the status bar tooltip and the Network as Code view say so:

- **Rendering templates** and **device previews**: the utils provider is a program. Templates are still checked: their directives, their YAML against the schema, and completion and hover in expressions.
- **The `nac-validate` task**, and `terraform init` or `tofu init`: no terminal, no programs.
- **Documentation links** in hover and the Network as Code view: the site of the data model documentation doesn't allow other sites to read its index (CORS), so the browser can't.

## Security

Some features run code from the workspace, so they only run in a trusted workspace ([Workspace Trust](https://code.visualstudio.com/docs/editing/workspaces/workspace-trust)):
- **Rules** are Python code from the workspace or the module.
- **The utils provider** is a program installed by `terraform init`.

In Restricted Mode:
- Data files and templates are still checked against the schema.
- Rules don't run.
- Templates aren't rendered.
- The workspace's `nac.rulesPaths` is ignored.
- The active Python environment isn't used to start nac-validate, as it can be the workspace's (a `.venv`, or a setting).

The settings that point to programs (`nac.server.command`, `nac.render.providerPath`), `nac.render.download` and `nac.docs.url`, which says where the documentation links lead, only take effect from your user settings, not from a workspace's settings.

## Commands

| Command | |
|---|---|
| **NAC: Get Started** | Open the walkthrough of the extension |
| **NAC: Render Device Configuration** | Open a device's rendered configuration |
| **NAC: Restart Server** | Look for projects again and restart their servers |
| **NAC: Show Effective Value** | Open the value at the cursor once all data files are merged: the files that set it, and the defaults of the keys it doesn't set, marked `# default` |
| **NAC: Reveal in Schema** | Select the schema's place of the key or value at the cursor in the Projects view |
| **NAC: Find in Schema** | Search the keys of a project's schema |
| **NAC: Open Documentation** | Open the page of netascode.cisco.com for the key at the cursor |
| **NAC: Validate with nac-validate** | Run the nac-validate command line on a project, as CI does |
| **NAC: Look for Projects Again** | Look for projects, without restarting the servers (also the refresh button of the Projects view) |
| **NAC: Show Output** | Open the log |

## Settings

| Setting | Default | |
|---|---|---|
| `nac.files` | `**/*.nac.{yaml,yml}` | Glob of NAC files, relative to the project |
| `nac.projects.exclude` | | Globs of directories, relative to the workspace folder, where the extension doesn't look for projects |
| `nac.schemaPath` | | Schema file; if empty, found the same way nac-validate finds it |
| `nac.rulesPaths` | | Rule directories, used with `nac.schemaPath` |
| `nac.rules.enabled` | `false` | Run the rules on each file (trusted workspaces only) |
| `nac.inlayHints.defaults` | `false` | Also show the defaults of the keys a map doesn't set as inlay hints; the hover lists them either way |
| `nac.codeLens.enabled` | `true` | Show code lenses: references of named items, rendering devices, the devices of a template |
| `nac.schema.download` | `true` | Download the module's schema from the Terraform Registry while the module isn't installed |
| `nac.schema.nearest` | `true` | If the module call's version has no schema, use that of the nearest higher release with one, or of the `main` branch, with its errors as warnings |
| `nac.render.enabled` | `true` | Render templates with the installed utils provider (trusted workspaces only) |
| `nac.render.providerPath` | | A `terraform-provider-utils` binary to render with instead (user settings only) |
| `nac.docs.url` | `https://netascode.cisco.com/docs/data_models/index.json` | The index of the data model documentation, for the links to its pages; downloaded once a day and kept for offline use; empty turns the links off (user settings only) |
| `nac.render.download` | `false` | Before `terraform init`, download the utils provider from the Terraform Registry to render with, with its checksum and signature checked (user settings only, trusted workspaces only) |
| `nac.server.command` | | Command that starts `nac-vscode serve` (user settings only) |
| `nac.server.webAssembly` | `fallback` | Run the bundled nac-validate on WebAssembly: `fallback` if there's no uv and no Python, `always`, or `never` (user settings only) |
