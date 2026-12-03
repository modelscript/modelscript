# `modelscript-sysml`

Zero-dependency Python SDK for ModelScript SysML v2.

## Features

- **`OmgRestClient`** (`modelscript_sysml.rest_client`): Stdlib `urllib.request` client for ModelScript's OMG Systems Modeling REST API (`ptc/2024-02-03`): `/projects`, `/projects/{id}/commits`, `/projects/{id}/commits/{commitId}/elements`, `/projects/{id}/commits/{commitId}/queries`, and `/projects/{id}/ingest`.

## Installation

```bash
pip install -e packages/python-sdk
```

To build a wheel and source distribution locally (runtime requires Python 3.9+ stdlib only):

```bash
pip wheel --no-build-isolation --no-deps -w dist packages/python-sdk
```

## Quickstart

### OMG SysML v2 REST API (`OmgRestClient`)

```python
from modelscript_sysml import OmgRestClient

client = OmgRestClient("http://localhost:3000/api/v1/sysml2")
projects = client.list_projects()
commit = client.ingest_sysml(projects[0]["@id"], "package Demo { part p; }")
elements = client.list_elements(projects[0]["@id"], commit["@id"])
```

## Running Tests

The test suite includes unit tests against a mock OMG REST server (`test_sdk.py`) and live CLI subprocess E2E tests (`test_cli_e2e.py`) exercising `sysml check` and `sysml render` against `languages/sysml2/examples/01-uav-airframe-parts/Airframe.sysml`:

```bash
python3 -m unittest discover -s packages/python-sdk/tests -v
```
