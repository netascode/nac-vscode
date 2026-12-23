# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Daniel Schmidt

"""The requests the TypeScript language server sends to ``nac-vscode serve``.

- ``initialize`` loads the schema and rules: from the given paths, or like the
  CLI from the project (local schema, bundles, installed module).
- ``validate`` returns the diagnostics of one file's text.
- ``schema/at`` describes the schema at a data path.
- ``workspace/update`` and ``workspace/remove`` set and forget the text of
  an open file of the model; ``workspace/validate`` returns the diagnostics
  of all its files, including those of the merged model.
- ``workspace/effective`` returns the merged value at a path of a file's
  data, the files that set it, and the defaults of keys that aren't set;
  ``workspace/defaultHints`` the defaults of the keys each map of a file
  doesn't set; ``workspace/lenses`` the items of a file that can be
  referred to by name, and its devices; ``workspace/referenceRanges``
  where a file's values refer to items by name.
- ``references/at`` returns the definitions and usages of a reference or
  reference target, ``references/choices`` the names of a kind,
  ``references/occurrences`` every place a name is written, for renaming.
- ``template/validate`` returns the diagnostics of a template's text,
  ``template/context`` what its expressions can use.
"""

import logging
import time
from importlib.metadata import version
from pathlib import Path
from typing import Any

from nac_validate import Validator
from nac_validate.constants import DEFAULT_RULES
from nac_validate.exceptions import ValidationError
from nac_validate.tftpl import include_path
from nac_yaml.yaml import load_yaml_files

from .diagnostics import file_diagnostics
from .rpc import INVALID_REQUEST, RpcError
from .schema_info import SchemaInfo
from .templates import render_inputs, template_context, template_diagnostics
from .workspace import Workspace

logger = logging.getLogger(__name__)


class Server:
    def __init__(self) -> None:
        self.validator: Validator | None = None
        self.info: SchemaInfo | None = None
        self.workspace: Workspace | None = None
        # Data path file templates render into, and the architecture key
        self.template_root: tuple[Any, ...] | None = None
        self.arch = ""
        self.root_dir: Path | None = None
        # For rendering templates with the utils provider
        self.template_dirs: list[Path] = []
        # The data directories and files: their .tftpl files are templates too
        self.data_paths: list[Path] = []
        self.defaults_path: Path | None = None
        # Whether the rules were imported, so they can run
        self.rules_loaded = False
        self.stopped = False

    def handlers(self) -> dict[str, Any]:
        return {
            "initialize": self.initialize,
            "validate": self.validate,
            "schema/at": self.schema_at,
            "workspace/update": self.workspace_update,
            "workspace/remove": self.workspace_remove,
            "workspace/validate": self.workspace_validate,
            "workspace/files": self.workspace_files,
            "schema/index": self.schema_index,
            "references/at": self.references_at,
            "workspace/effective": self.workspace_effective,
            "workspace/defaultHints": self.workspace_default_hints,
            "workspace/lenses": self.workspace_lenses,
            "workspace/referenceRanges": self.workspace_reference_ranges,
            "references/choices": self.references_choices,
            "references/occurrences": self.references_occurrences,
            "template/validate": self.template_validate,
            "template/context": self.template_context,
            "render/inputs": self.render_inputs,
            "shutdown": lambda _params: None,
            "exit": self.exit,
        }

    def initialize(self, params: dict[str, Any] | None) -> dict[str, Any]:
        """Load the schema, and the rules if ``loadRules`` (default True).

        Rules are Python files, of the workspace, a bundle or the module, and
        loading them imports them, which runs their code. Without
        ``loadRules``, e.g. in an untrusted workspace, rule files are only
        read to count them, and no rule runs.
        """
        params = params or {}
        start = time.perf_counter()
        root = Path(params.get("rootPath") or ".")
        schema_path = params.get("schemaPath")
        load_rules = params.get("loadRules", True)
        rules = [Path(p) for p in params.get("rulesPaths") or []]
        fallback = params.get("fallbackSchemaPath")
        origin_label = None
        try:
            if schema_path:
                validator = Validator.from_paths(
                    Path(schema_path), (rules or DEFAULT_RULES) if load_rules else []
                )
            else:
                validator = Validator.from_project(
                    root, artifacts=True, inspect_only=not load_rules
                )
                if validator.schema is None and fallback:
                    # Of a module not installed yet: a local one, or downloaded
                    fallback_rules = [
                        Path(p) for p in params.get("fallbackRulesPaths") or []
                    ]
                    validator = Validator.from_paths(
                        Path(fallback), fallback_rules if load_rules else []
                    )
                    schema_path = fallback
                    origin_label = params.get("fallbackLabel") or "fallback"
        except ValidationError as e:
            # The schema or rules are missing or broken: a problem of the
            # configuration, reported without a traceback
            raise RpcError(INVALID_REQUEST, str(e)) from e
        if validator.schema is None:
            raise RpcError(
                INVALID_REQUEST,
                params.get("noSchemaMessage")
                or "No schema found: install the module (terraform init) or set "
                "nac.schemaPath",
            )
        rule_count = len(validator.rules)
        if not load_rules:
            # Declared rules (inspect_only) cannot run
            validator.rules = {}
        self.validator = validator
        self.rules_loaded = load_rules
        origin = validator.schema_origin
        schema_file = schema_path or (origin.schema if origin else None)
        defaults_path = params.get("defaultsPath") or _defaults_next_to(schema_file)
        defaults = None
        self.defaults_path = None
        if defaults_path is not None and Path(defaults_path).is_file():
            defaults = load_yaml_files([Path(defaults_path)], typ="safe")
            if defaults:
                self.defaults_path = Path(defaults_path)
        self.info = SchemaInfo(validator.schema, defaults)
        root_keys = self.info.root_keys()
        self.arch = next((k for k in root_keys if k != "defaults"), "")
        self.root_dir = Path(params["rootPath"]) if params.get("rootPath") else None
        self.template_dirs = [Path(p) for p in params.get("templatePaths") or []]
        self.data_paths = [Path(p) for p in params.get("dataTemplatePaths") or []]
        # The include file templates render into: as given, else of the
        # manifest of a bundle or the module (templates.file.root), like the
        # CLI, else the configuration of a device
        include = params.get("templateRoot") or validator.template_include
        self.template_root = include_path(validator.schema, include)
        model_paths = params.get("modelPaths")
        files = 0
        if model_paths:
            # Without data directories, the model is the NAC files of the
            # workspace, told from other YAML files by their root key
            self.workspace = Workspace(
                validator,
                model_paths,
                root_keys if params.get("filterByRootKey") else None,
                strict=params.get("strict", True),
                exclude=[p for p in (schema_file, defaults_path) if p is not None],
            )
            files = len(self.workspace.files)
        return {
            "nacValidate": version("nac-validate"),
            "nacVscode": version("nac-vscode"),
            # Root keys of the schema, e.g. nxos, to recognise data files
            "rootKeys": root_keys,
            "modelFiles": files,
            "templateRoot": (
                list(self.template_root) if self.template_root is not None else None
            ),
            "schema": {
                "path": str(schema_file) if schema_file is not None else None,
                "origin": origin_label or (origin.tag if origin else "local"),
                "version": origin.version if origin else None,
            },
            "rules": rule_count,
            "rulesLoaded": load_rules,
            "defaults": (
                str(defaults_path) if self.defaults_path is not None else None
            ),
            "ms": _ms(start),
        }

    def validate(self, params: dict[str, Any]) -> dict[str, Any]:
        validator = self._validator()
        start = time.perf_counter()
        diagnostics = file_diagnostics(
            validator,
            params["text"],
            Path(params.get("path") or params.get("uri") or "<buffer>"),
            strict=params.get("strict", True),
            rules=params.get("rules", False) and self.rules_loaded,
            fail_on=params.get("failOn", "LOW"),
        )
        return {"diagnostics": diagnostics, "ms": _ms(start)}

    def schema_at(self, params: dict[str, Any]) -> dict[str, Any] | None:
        return self._info().at(params.get("path") or [])

    def workspace_update(self, params: dict[str, Any]) -> dict[str, Any]:
        """Set the text of a file; returns whether it is part of the model."""
        return {"inModel": self._workspace().update(params["path"], params["text"])}

    def workspace_remove(self, params: dict[str, Any]) -> dict[str, Any]:
        """Forget a file, or the files of a deleted directory; returns whether
        the model changed."""
        return {"changed": self._workspace().remove(params["path"])}

    def workspace_validate(self, params: dict[str, Any] | None) -> dict[str, Any]:
        params = params or {}
        start = time.perf_counter()
        files = self._workspace().validate(
            rules=params.get("rules", False) and self.rules_loaded,
            fail_on=params.get("failOn", "LOW"),
        )
        return {"files": files, "ms": _ms(start)}

    def schema_index(self, _params: Any) -> dict[str, Any]:
        """Every place of the schema, with its summary, for a search."""
        return {"places": self._info().index()}

    def workspace_files(self, _params: Any) -> dict[str, Any]:
        """The data files, in the order they are merged, and whether each parses."""
        return {
            "files": [
                {"path": f.path, "parses": f.yaml_error is None}
                for f in self._workspace()._ordered()
            ]
        }

    def workspace_effective(self, params: dict[str, Any]) -> dict[str, Any] | None:
        """The merged value at a path of a file's data, and the files that set it."""
        return self._workspace().effective_at(
            params["path"],
            params.get("dataPath") or [],
            self._info().defaults,
            config_root=self._config_root(),
            yaml=params.get("yaml", True),
        )

    def workspace_default_hints(self, params: dict[str, Any]) -> dict[str, Any]:
        """The defaults of the keys each map of a file doesn't set."""
        return {
            "hints": self._workspace().default_hints(
                params["path"],
                self._info().defaults,
                config_root=self._config_root(),
            )
        }

    def workspace_lenses(self, params: dict[str, Any]) -> dict[str, Any]:
        """The items of a file that can be referred to by name, and its devices."""
        return self._workspace().lens_items(params["path"], self.arch)

    def workspace_reference_ranges(self, params: dict[str, Any]) -> dict[str, Any]:
        """Where a file's values refer to items by name, for semantic highlighting."""
        return {"ranges": self._workspace().reference_ranges(params["path"])}

    def references_at(self, params: dict[str, Any]) -> dict[str, Any] | None:
        return self._workspace().references_at(
            params["path"], params.get("dataPath") or []
        )

    def references_occurrences(self, params: dict[str, Any]) -> dict[str, Any] | None:
        return self._workspace().occurrences_at(
            params["path"], params.get("dataPath") or [], params.get("newName")
        )

    def references_choices(self, params: dict[str, Any]) -> list[str]:
        return self._workspace().choices(params["kind"])

    def template_validate(self, params: dict[str, Any]) -> dict[str, Any]:
        validator = self._validator()
        start = time.perf_counter()
        # Without a template root, only the directives and the YAML are checked
        diagnostics = template_diagnostics(
            validator,
            params["text"],
            self.template_root,
            strict=params.get("strict", True),
            rendered=params.get("rendered"),
            data=self._device_configurations() if params.get("rendered") else None,
            total=params.get("total"),
        )
        return {"diagnostics": diagnostics, "ms": _ms(start)}

    def template_context(self, params: dict[str, Any]) -> dict[str, Any]:
        self._validator()
        return template_context(
            self.workspace, self.arch, self.root_dir, params["path"]
        )

    def render_inputs(self, params: dict[str, Any]) -> dict[str, Any]:
        """The arguments of render_device_configs of the utils provider, for
        a template (``path``), or for all devices."""
        self._validator()
        return render_inputs(
            self.workspace,
            self.arch,
            self.root_dir,
            self.template_dirs,
            self.defaults_path,
            params.get("path"),
            params.get("openTemplates") or {},
            self.data_paths,
        )

    def exit(self, _params: Any) -> None:
        self.stopped = True

    def _device_configurations(self) -> dict[str, Any]:
        """The configuration of each device in the data, before rendering."""
        merged = self.workspace._merge() if self.workspace is not None else None
        if merged is None:
            return {}
        section = merged.result.data.get(self.arch)
        devices = section.get("devices") if isinstance(section, dict) else None
        return {
            str(d.get("name")): d.get("configuration")
            for d in devices or []
            if isinstance(d, dict)
        }

    def _config_root(self) -> tuple[Any, ...]:
        """Where the utils provider takes the defaults of devices from."""
        return (self.arch, "devices", 0, "configuration")

    def _workspace(self) -> Workspace:
        if self.workspace is None:
            raise RpcError(INVALID_REQUEST, "No workspace: initialize with modelPaths")
        return self.workspace

    def _validator(self) -> Validator:
        if self.validator is None:
            raise RpcError(INVALID_REQUEST, "Not initialized")
        return self.validator

    def _info(self) -> SchemaInfo:
        if self.info is None:
            raise RpcError(INVALID_REQUEST, "Not initialized")
        return self.info


def _defaults_next_to(schema_path: str | Path | None) -> Path | None:
    """``defaults/defaults.yaml`` of a module whose schema is ``nac/schema.yaml``."""
    if schema_path is None:
        return None
    return Path(schema_path).resolve().parent.parent / "defaults" / "defaults.yaml"


def _ms(start: float) -> float:
    return round((time.perf_counter() - start) * 1000, 2)
