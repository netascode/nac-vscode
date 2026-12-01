# A Network as Code project

The extension works on a Terraform project that calls a Network as Code module, with the module's YAML data files:

```hcl
module "nxos" {
  source  = "netascode/nac-nxos/nxos"
  version = "0.4.1"

  yaml_directories     = ["data/"]
  template_directories = ["templates/"]
}
```

Open the folder with the `.tf` file, or a repository with several projects in subfolders. The module doesn't need to be installed yet: before `terraform init`, its schema is downloaded from the Terraform Registry.

Data files are the YAML files of `yaml_directories` and `yaml_files`, files named `*.nac.yaml`, and YAML files whose root key is the schema's, such as `nxos:`.
