# Changelog

## Unreleased

Initial release.

- Validation of Network as Code data files as you type, with the schema of the project's Terraform module and the latest nac-validate release compatible with the version it was tested with, including errors of the merged data and optional semantic rules
- Completion, hover with links to the data model documentation, outline, go to definition, find usages, rename and quick fixes
- Completion of a new list item with all its required keys at once
- Semantic highlighting of values that refer to items by name
- Effective values: the hover of a key tells which file's value is kept once the data files are merged, and **NAC: Show Effective Value** opens the merged value at the cursor with its sources and defaults
- The defaults of the keys a map doesn't set, in the hover of its first line, and optionally as inlay hints (`nac.inlayHints.defaults`)
- Go to Symbol in Workspace (Ctrl+T) finds devices, VRFs, interfaces and other named items in all data files
- Templates (`*.yaml.tftpl`): highlighting, schema checks, completion and signature help of functions inside `${ }`, rendering with the Terraform utils provider and a preview of each device's configuration
- A Network as Code view in the Explorer with each project's module, schema, data files, templates and devices, and a Schema Details view of the selected key
- Code lenses with the references of named items, a button that renders each device, and the devices a template applies to (`nac.codeLens.enabled`)
- A getting-started walkthrough (**NAC: Get Started**)
- A `nac-validate` task that runs the same checks as CI, and snippets for module calls and template directives
- Workspaces with many projects: servers start once a project's file is opened, errors pop up only for projects in use, `nac.projects.exclude` leaves directories out
