# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Daniel Schmidt

"""``nac-vscode serve``: answer the language server's requests over stdio."""

import argparse
import logging
import sys

from . import __version__
from .rpc import serve
from .server import Server


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="nac-vscode")
    parser.add_argument("--version", action="version", version=__version__)
    commands = parser.add_subparsers(dest="command", required=True)
    serve_parser = commands.add_parser(
        "serve", help="Answer JSON-RPC requests on stdin and stdout"
    )
    serve_parser.add_argument(
        "--log-level", default="WARNING", help="Level of the log written to stderr"
    )
    args = parser.parse_args(argv)
    # stdout carries the JSON-RPC messages, so everything else goes to stderr
    logging.basicConfig(stream=sys.stderr, level=args.log_level.upper())
    server = Server()
    serve(
        server.handlers(),
        sys.stdin.buffer,
        sys.stdout.buffer,
        should_stop=lambda: server.stopped,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
