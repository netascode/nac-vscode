# A Network as Code project

The extension works on a Terraform project that calls a Network as Code module, with the module's YAML data files:

```hcl
module "nxos" {
  source  = "netascode/nac-nxos/nxos"
  version = "0.4.1"

  yaml_directories = ["data/"]
}
```

Device templates (`*.yaml.tftpl`) are optional. Newer module releases read them from `yaml_directories` with the data, such as `["data/", "templates/"]`, and their names must end in `.tftpl`. Earlier releases read them from `template_directories` and `template_files` instead.

Open the folder with the `.tf` file, or a repository with several projects in subfolders. The module doesn't need to be installed yet: before `terraform init`, its schema is downloaded from the Terraform Registry.

Data files are the YAML files of `yaml_directories` and `yaml_files`, files named `*.nac.yaml`, and YAML files whose root key is the schema's, such as `nxos:`.
