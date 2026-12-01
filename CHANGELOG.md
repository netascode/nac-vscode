# Changelog

## Unreleased

Initial release.

- Validation of Network as Code data files as you type, with the schema of the project's Terraform module and the same nac-validate checks as CI, including errors of the merged data
- Completion, hover with links to the data model documentation, references, rename, quick fixes, and the effective value of keys set in several files
- Templates (`*.yaml.tftpl`): schema checks, completion and signature help inside `${ }`, and a preview of each device's rendered configuration
- A Network as Code view in the Explorer, code lenses, a `nac-validate` task and a getting-started walkthrough

See the [README](https://github.com/netascode/nac-vscode#readme) for all features.
