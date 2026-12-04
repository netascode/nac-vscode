# NX-OS fixtures

The end-to-end test (`test/e2e.ts`) runs on these files. They are copies, at fixed commits, so the test doesn't change when the other repositories do:

- `module/`: `nac/schema.yaml`, `nac/manifest.yaml`, `nac/rules/`, `defaults/defaults.yaml` and `LICENSE` (Apache-2.0) of [netascode/terraform-nxos-nac-nxos](https://github.com/netascode/terraform-nxos-nac-nxos/tree/a390f59c51a520ff89f2a1c5ecd5816f9138333e) at `a390f59c51a520ff89f2a1c5ecd5816f9138333e`
- `example/`: `main.tf`, `data/` and `templates/` of [netascode/nac-nxos-vxlan-example](https://github.com/netascode/nac-nxos-vxlan-example/tree/9aedf138193172460b36d469f41a7921f1207080) at `9aedf138193172460b36d469f41a7921f1207080`

Don't edit them, except for one change: `example/main.tf` reads the templates from `yaml_directories` (`["data/", "templates/"]`), as newer module releases do, instead of `template_directories`. To take newer commits, run `./scripts/update-fixtures.sh [<module ref> [<example ref>]]`, then `npm run e2e`, and change the test where the new schema or data needs it.
