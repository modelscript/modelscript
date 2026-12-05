# SPDX-License-Identifier: AGPL-3.0-or-later

"""OMG SysML v2 Systems Modeling REST API (ptc/2024-02-03) stdlib client."""

from __future__ import annotations

import json
from typing import Any, Mapping
import urllib.error
import urllib.parse
import urllib.request


class OmgRestError(RuntimeError):
    """Raised when an OMG SysML v2 REST API request fails."""

    def __init__(self, status: int, message: str, body: Any = None) -> None:
        self.status = status
        self.message = message
        self.body = body
        super().__init__(f"HTTP {status}: {message}")


def _unwrap_collection(payload: Any) -> list[dict[str, Any]]:
    """Extract collection members from JSON-LD Collection envelopes or bare lists."""
    if isinstance(payload, list):
        return payload
    if isinstance(payload, dict) and isinstance(payload.get("members"), list):
        return payload["members"]
    return []


class OmgRestClient:
    """Zero-dependency stdlib client for ModelScript's OMG SysML v2 REST API (ptc/2024-02-03).

    Supports ``/projects``, ``/projects/{id}/commits``,
    ``/projects/{id}/commits/{commitId}/elements``,
    ``/projects/{id}/commits/{commitId}/queries``, and ``/projects/{id}/ingest``.
    """

    def __init__(
        self,
        base_url: str = "http://localhost:3000/api/v1/sysml2",
        *,
        token: str | None = None,
        headers: Mapping[str, str] | None = None,
        timeout: float = 30.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.default_headers = dict(headers) if headers else {}
        self.timeout = timeout

    def _build_url(self, path: str, query: Mapping[str, Any] | None = None) -> str:
        url = f"{self.base_url}/{path.lstrip('/')}"
        if query:
            filtered = {k: str(v) for k, v in query.items() if v is not None}
            if filtered:
                url = f"{url}?{urllib.parse.urlencode(filtered)}"
        return url

    @staticmethod
    def _quote(segment: str) -> str:
        return urllib.parse.quote(segment, safe="")

    def _request(
        self,
        method: str,
        path: str,
        *,
        query: Mapping[str, Any] | None = None,
        body: Any = None,
    ) -> Any:
        url = self._build_url(path, query=query)
        req_headers: dict[str, str] = {
            "Accept": "application/ld+json, application/json",
            **self.default_headers,
        }
        if self.token:
            req_headers.setdefault("Authorization", f"Bearer {self.token}")

        data: bytes | None = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            req_headers["Content-Type"] = "application/json; charset=utf-8"

        req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read()
                if resp.status == 204 or not raw:
                    return None
                return json.loads(raw.decode("utf-8"))
        except urllib.error.HTTPError as exc:
            raw_err = exc.read()
            parsed_err: Any = None
            err_msg = exc.reason or "HTTP error"
            if raw_err:
                text_err = raw_err.decode("utf-8", errors="replace")
                try:
                    parsed_err = json.loads(text_err)
                    if isinstance(parsed_err, dict) and isinstance(parsed_err.get("error"), str):
                        err_msg = parsed_err["error"]
                    else:
                        err_msg = text_err
                except json.JSONDecodeError:
                    parsed_err = text_err
                    err_msg = text_err
            raise OmgRestError(exc.code, err_msg, body=parsed_err) from exc
        except urllib.error.URLError as exc:
            raise OmgRestError(0, str(exc.reason)) from exc

    # ── Projects ──

    def list_projects(self) -> list[dict[str, Any]]:
        """GET /projects: List all projects."""
        return _unwrap_collection(self._request("GET", "/projects"))

    def get_project(self, project_id: str) -> dict[str, Any]:
        """GET /projects/{id}: Fetch a single project by ID."""
        res = self._request("GET", f"/projects/{self._quote(project_id)}")
        assert isinstance(res, dict)
        return res

    def create_project(self, name: str, description: str | None = None) -> dict[str, Any]:
        """POST /projects: Create a new SysML v2 project."""
        payload: dict[str, Any] = {"name": name}
        if description is not None:
            payload["description"] = description
        res = self._request("POST", "/projects", body=payload)
        assert isinstance(res, dict)
        return res

    def delete_project(self, project_id: str) -> None:
        """DELETE /projects/{id}: Delete a project."""
        self._request("DELETE", f"/projects/{self._quote(project_id)}")

    # ── Commits ──

    def list_commits(self, project_id: str) -> list[dict[str, Any]]:
        """GET /projects/{id}/commits: List commits in a project."""
        return _unwrap_collection(self._request("GET", f"/projects/{self._quote(project_id)}/commits"))

    def get_commit(self, project_id: str, commit_id: str) -> dict[str, Any]:
        """GET /projects/{id}/commits/{commitId}: Fetch a single commit."""
        res = self._request(
            "GET",
            f"/projects/{self._quote(project_id)}/commits/{self._quote(commit_id)}",
        )
        assert isinstance(res, dict)
        return res

    def create_commit(
        self,
        project_id: str,
        description: str,
        *,
        elements: list[dict[str, Any]] | None = None,
        relationships: list[dict[str, Any]] | None = None,
        branch: str | None = None,
    ) -> dict[str, Any]:
        """POST /projects/{id}/commits: Create a new commit."""
        payload: dict[str, Any] = {
            "description": description,
            "elements": elements if elements is not None else [],
            "relationships": relationships if relationships is not None else [],
        }
        if branch is not None:
            payload["branch"] = branch
        res = self._request("POST", f"/projects/{self._quote(project_id)}/commits", body=payload)
        assert isinstance(res, dict)
        return res

    # ── Elements & Relationships ──

    def list_elements(
        self,
        project_id: str,
        commit_id: str,
        *,
        element_type: str | None = None,
        type: str | None = None,  # noqa: A002 - matches OMG query param 'type'
        name: str | None = None,
        page_size: int | None = None,
        page_after: str | None = None,
    ) -> list[dict[str, Any]]:
        """GET /projects/{id}/commits/{commitId}/elements: List elements in a commit."""
        query: dict[str, Any] = {
            "type": type if type is not None else element_type,
            "name": name,
            "page[size]": page_size,
            "page[after]": page_after,
        }
        res = self._request(
            "GET",
            f"/projects/{self._quote(project_id)}/commits/{self._quote(commit_id)}/elements",
            query=query,
        )
        return _unwrap_collection(res)

    def get_element(self, project_id: str, commit_id: str, element_id: str) -> dict[str, Any]:
        """GET /projects/{id}/commits/{commitId}/elements/{elementId}: Fetch one element."""
        res = self._request(
            "GET",
            (
                f"/projects/{self._quote(project_id)}/commits/{self._quote(commit_id)}"
                f"/elements/{self._quote(element_id)}"
            ),
        )
        assert isinstance(res, dict)
        return res

    def get_element_relationships(
        self,
        project_id: str,
        commit_id: str,
        element_id: str,
    ) -> list[dict[str, Any]]:
        """GET /projects/{id}/commits/{commitId}/elements/{elementId}/relationships."""
        res = self._request(
            "GET",
            (
                f"/projects/{self._quote(project_id)}/commits/{self._quote(commit_id)}"
                f"/elements/{self._quote(element_id)}/relationships"
            ),
        )
        return _unwrap_collection(res)

    # ── Queries & Ingestion ──

    def run_query(
        self,
        project_id: str,
        commit_id: str,
        query: Mapping[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        """POST /projects/{id}/commits/{commitId}/queries: Run a structured query."""
        res = self._request(
            "POST",
            f"/projects/{self._quote(project_id)}/commits/{self._quote(commit_id)}/queries",
            body=dict(query) if query is not None else {},
        )
        return _unwrap_collection(res)

    def ingest_sysml(
        self,
        project_id: str,
        source: str,
        *,
        description: str | None = None,
        uri: str | None = None,
        branch: str | None = None,
    ) -> dict[str, Any]:
        """POST /projects/{id}/ingest: Ingest textual SysML v2 source into a new commit."""
        payload: dict[str, Any] = {"source": source}
        if description is not None:
            payload["description"] = description
        if uri is not None:
            payload["uri"] = uri
        if branch is not None:
            payload["branch"] = branch
        res = self._request("POST", f"/projects/{self._quote(project_id)}/ingest", body=payload)
        assert isinstance(res, dict)
        return res
