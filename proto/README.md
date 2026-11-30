# Vendored protocol definitions

`tfplugin6.proto` is the Terraform plugin protocol version 6.11, copied unchanged from
[terraform-plugin-go](https://github.com/hashicorp/terraform-plugin-go) v0.31.0
(`tfprotov6/internal/tfplugin6/tfplugin6.proto`), as its header asks plugin
implementations to do. It is licensed under the MPL-2.0, like this repository.
The language server uses it to call functions of terraform-provider-utils.
