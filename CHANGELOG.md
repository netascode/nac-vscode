# Changelog

## Unreleased

Initial release.

- Validation of Network as Code data files as you type, with the schema of the project's Terraform module and the nac-validate version it pins, including errors of the merged data and optional semantic rules
- Completion, hover with links to the data model documentation, outline, go to definition, find usages, rename and quick fixes
- Effective values: the hover of a key tells which file's value is kept once the data files are merged, and **NAC: Show Effective Value** opens the merged value at the cursor with its sources and defaults
- Inlay hints with the defaults of the keys a map doesn't set (`nac.inlayHints.defaults`)
- Go to Symbol in Workspace (Ctrl+T) finds devices, VRFs, interfaces and other named items in all data files
- Templates (`*.yaml.tftpl`): highlighting, schema checks, completion inside `${ }`, rendering with the Terraform utils provider and a preview of each device's configuration
- A Network as Code view in the Explorer with each project's module, schema, data files, templates and devices
- A `nac-validate` task that runs the same checks as CI, and snippets for module calls and template directives
- Workspaces with many projects: servers start once a project's file is opened, errors pop up only for projects in use, `nac.projects.exclude` leaves directories out
