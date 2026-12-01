# What the extension found

Open a data file. The **NAC** item in the status bar shows the architecture, and its tooltip says:

- which nac-validate runs, and how it was started (uv runs the latest release compatible with the version the module was tested with);
- where the schema comes from: the installed module, the registry, or `nac.schemaPath`;
- how many data files and rules were found;
- whether templates are rendered with the utils provider.

Click it to open the log. If something is missing, a notification offers what helps: installing uv, running `terraform init`, or setting the schema.
