# Validating as CI does

**NAC: Validate with nac-validate**, also a button on each project in the Network as Code view, runs the nac-validate command line on a project in a terminal, as CI does:

- with the latest nac-validate release compatible with the version the module was tested with, using `uvx`;
- with the project's schema and rules, which always run;
- on the data and templates of the module calls.

Errors and warnings that name a file go to the Problems panel. Rule violations name a place in the data rather than a file, so they're only in the terminal.

The checks as you type are the same, except that the rules only run there with `nac.rules.enabled` (trusted workspaces only).
