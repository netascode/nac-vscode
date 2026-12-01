# A device's rendered configuration

The NX-OS, IOS-XE and IOS-XR modules render each device's configuration from `global`, device groups, template instances, templates and the device, with the utils provider, as `terraform plan` does. The extension does the same:

- errors of templates (`*.yaml.tftpl`) show as you edit them, for the devices they apply to;
- **NAC: Render Device Configuration**, or the **Render configuration** code lens above a device, opens a device's configuration, which follows your changes to the data and templates.

Rendering needs the utils provider: `terraform init` installs it, or turn on `nac.render.download`. It only runs in a trusted workspace.
