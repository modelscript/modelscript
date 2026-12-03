# SPDX-License-Identifier: AGPL-3.0-or-later

"""ModelScript SysML v2 Python SDK."""

from __future__ import annotations

from .rest_client import OmgRestClient, OmgRestError

__version__ = "0.1.0"

__all__ = [
    "__version__",
    "OmgRestClient",
    "OmgRestError",
]
