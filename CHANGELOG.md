# Changelog

## Unreleased

- Hover, completion, the Network as Code view and the schema search describe regular expressions in words, like the data model documentation: `string (1–64 characters: letters, digits and _ . : -)` rather than `string matching ^[a-zA-Z0-9_.:-]{1,64}$`. Patterns that are more than a set of characters and a length are still shown as they are, in hovers as code

## 0.3.0

- The extension runs in VS Code in the browser: vscode.dev, github.dev and the GitLab Web IDE. Its language server runs in a web worker, and nac-validate, the bundled one, on WebAssembly (Pyodide) in a worker of its own, so the checks as you type, completion, hover, references, rename and the Network as Code view work there, with nothing to install. The workspace's files are read with VS Code's file system API. The schema of a registry module comes from its GitHub repository, as browsers can't read the Terraform Registry. Rendering templates, device previews, the `nac-validate` task and the documentation links need programs or sites the browser can't reach, so they are off there, and the status says so
- Without uv and without Python 3.11 or later, the extension runs the bundled nac-validate on WebAssembly ([Pyodide](https://pyodide.org)), with the Node.js of VS Code, rather than not starting: it needs nothing installed and works offline, but starts about a second later and checks take about twice as long, so the status bar shows a warning that suggests installing uv. `nac.server.webAssembly` turns it off (`never`), or uses it instead of uv and Python (`always`)
- The bundled nac-validate no longer imports Python files of the project's directory in place of modules of the standard library (e.g. an `argparse.py` there), which ran the workspace's code even in Restricted Mode
- Deleting a folder of data files removes its files from the model, and their errors from the Problems view, rather than keeping them
- The "No schema found" error can be turned off with **Don't Show Again** in a workspace with one project too, rather than popping up each session: for example for an architecture whose module has no schema yet, or an Ansible project, whose files Red Hat YAML still checks

## 0.2.1

- Before `terraform init`, a module version without a schema (older NAC module releases have none) uses the schema of the nearest higher release that has one, or, while no release has one, of the module's `main` branch, rather than no schema. Its errors are warnings, as the data model may differ, and the status bar names the version the schema is of. It only helps while you edit: the `nac-validate` task still runs without a schema, as CI does for this version, so its result matches CI. `nac.schema.nearest` turns this off
- The `nac-validate` task no longer passes `--artifacts` to a nac-validate older than 2.1.0, which doesn't know it, when there is no schema to pass: it finds the project's `.schema.yaml` as before
- Bundle nac-validate 2.3.1

## 0.2.0

- Hover and signature help describe `index`, `length`, `replace`, `coalesce` and `lookup` as they work from utils provider 2.8.0, as in Terraform: `index(list, value)` returns the position of a value, `length` also counts the characters of a string, `replace` also replaces matches of a regular expression surrounded by slashes, `coalesce` skips empty strings, and the default of `lookup` is optional (`default?`)
- Completion, hover and signature help no longer offer `strlen` and `regexreplace`, which utils provider 2.8.0 removes: `length` counts the characters of a string, and `replace` replaces matches of a regular expression surrounded by slashes
- Completion, hover and signature help offer `parse_vlans` and `expand_interfaces`, the network functions of device templates
- Templates can use what utils provider 2.7.0 adds: the `%{ set name = expression }` directive is highlighted (checked as a directive from nac-validate 2.3.0), completion and hover offer the names it sets, and a `set` snippet inserts one. Completion and hover offer the `ITEMS` variable, with the templates, the keys of an item and the variables of the instances of a template (`ITEMS.network[0].variables.`)
- Completion and signature help offer the template functions of utils provider 2.8.0
- Require nac-validate 2.3.0 or later, which checks `set` directives and `ITEMS` (2.2.0 reports `%{ set }` as an unknown directive), and bundle 2.3.0

## 0.1.1

- Templates (`.tftpl`) in `yaml_directories` and `yaml_files`, where newer module releases read them, are rendered and previewed like those in `template_directories` and `template_files`, and are never read as data
- A template that can't be rendered for a device for a reason outside it (an error of the data, or a template file the provider isn't given) has a warning on its first line with the provider's error, rather than unexplained warnings that its interpolations are not checked
- A warning in the status bar when a module call's source changed to or from a local path since `terraform init`, as the module installed before is still used
- The `nac-module-templates` snippet puts the templates of an NX-OS module call in `yaml_directories`; `nac-module-template-directories` inserts a module call with `template_directories`

## 0.1.0

Initial release.

- Validation of Network as Code data files as you type, with the schema of the project's Terraform module and the same nac-validate checks as CI, including errors of the merged data
- Completion, hover with links to the data model documentation, references, rename, quick fixes, and the effective value of keys set in several files
- Templates (`*.yaml.tftpl`): schema checks, completion and signature help inside `${ }`, and a preview of each device's rendered configuration
- A Network as Code view in the Explorer, code lenses, a `nac-validate` task and a getting-started walkthrough

See the [README](https://github.com/netascode/nac-vscode#readme) for all features.
