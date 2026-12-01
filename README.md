# Network as Code for VS Code

Validation, completion and hover for [Network as Code](https://netascode.cisco.com) data files and templates. The extension runs the same nac-validate checks as your CI, as you type.

## Features

- **Errors as you type:** YAML syntax and schema errors at the key they belong to, and errors that only show once all data files are merged, such as references to names that aren't defined or keys that must be unique across files.
- **Completion** of keys and values, required keys first, with allowed values and defaults. In a new list item, one completion inserts all its required keys at once.
- **Hover:** type, limits, allowed values, the default from the module's `defaults.yaml`, and a link to the key's page of the [data model documentation](https://netascode.cisco.com/docs/data_models/overview/).
- **Effective value:** the hover of a key set in several data files says which value is kept once they're merged, and which it overrides, and when a value equals its default. **NAC: Show Effective Value** opens the merged value at the cursor, with the files that set it and the defaults of the keys that aren't set.
- **References:** go to definition, find all usages, and rename (**F2**) a name across files. Values that refer to an item by name are highlighted differently from other strings.
- **Quick fixes** for misspelt values, keys and references, missing required keys, and `# nac-validate: ignore[...]` comments for rule violations.
- **Defaults:** the hover of a map's first line lists the defaults of the keys it doesn't set, once all data files are merged; `nac.inlayHints.defaults` also shows them as inlay hints.
- **Outline** of each file, with list items named by their primary key (`devices › LEAF1`), and **Go to Symbol in Workspace** (**Ctrl+T** / **Cmd+T**) across all data files: devices, VRFs, interfaces and other items named by their key.
- **Semantic rules** (optional): the module's rules on the merged data.
- **Templates** (`*.yaml.tftpl`): highlighting, and the YAML around `%{ }` and `${ }` checked against the schema, with completion of variables and functions inside `${ }`, and the parameters of a function as you type its arguments.
- **Rendering:** with the Terraform utils provider, templates are rendered for each device like `terraform plan` does, and **NAC: Render Device Configuration** previews a device's configuration as you edit.
- **Projects view** in the Explorer: the schema, data files, templates and devices of each project, as the extension sees them, with **Schema Details** of the selected key below it.
- **Code lenses:** the references of each item other data refers to by name, **Render configuration** above each device, and the devices a template applies to.
- **Validate as CI does:** **NAC: Validate with nac-validate** runs the nac-validate command line on a project, with its findings in the Problems panel.
- **Snippets** for a module call in `.tf` files and for template directives.

## Requirements

- A Network as Code Terraform project: a module call such as `netascode/nac-nxos/nxos` in a `.tf` or `.tofu` file, with its YAML data files.
- Python 3.11 or later on `PATH`, or [uv](https://docs.astral.sh/uv/). With uv, the extension runs the latest nac-validate release compatible with the version the module was tested with, as the `nac` CLI does. Otherwise it uses the nac-validate bundled with the extension, which works offline.
- For rendering templates: the utils provider, installed by `terraform init` or `tofu init`. Alternatively, turn on `nac.render.download`.

## Getting started

1. Open the folder with your Terraform project, or a repository with several projects in subfolders.
2. Open a data file. The status bar item **NAC** shows which nac-validate version runs, which schema it uses, and how many data files and rules it found. Click it to open the log.

**NAC: Get Started** opens a walkthrough of the extension.

The module doesn't need to be installed yet: before `terraform init`, the schema of the module call is downloaded from the Terraform Registry. After `terraform init`, the extension switches to the installed module on its own.

If nac-validate can't start, or no schema is found, a notification offers what helps: installing uv, running `terraform init`, or setting the schema.

## Workspace trust

Rules (Python code) and the utils provider (a program) only run in a [trusted workspace](https://code.visualstudio.com/docs/editing/workspaces/workspace-trust). In Restricted Mode, data files and templates are still checked against the schema.

## With Red Hat YAML

Both extensions can be installed together. This extension takes over the schema checks of the NAC files it checks itself, so errors, completion and hover don't show twice; Red Hat YAML still formats them and checks their YAML syntax.

## Known limitations

- **One module's data:** if a project has several module calls, their data is checked as one set. Terraform keeps each call's data separate.
- **Ansible:** projects of the Ansible collections, such as ansible-dc-vxlan, aren't recognised as such. Unless the workspace folder has another project, their files are checked as NAC files of the folder, with the schema from `nac.schemaPath`, and without the collection's rules.
- **Function completion:** the functions offered inside `${ }` come from a fixed list, which may not match the version of the utils provider you use.

## Learn more

The [guide](GUIDE.md) describes how projects, data files and the schema are found, which nac-validate runs, templates and rendering, the Projects view, snippets, security, and all commands and settings.

## License

[MPL-2.0](LICENSE). The extension includes open source packages under their own licenses: the npm packages listed in `dist/ThirdPartyNotices.txt`, and the Python packages in `bundled/python`, with their licenses in their `*.dist-info` directories.
