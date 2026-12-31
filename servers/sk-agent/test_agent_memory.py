#!/usr/bin/env python3
"""The agents' vector memory works, and diagnostics() says when it does not.

roo-extensions#6019, measured on ai-01 on 2026-12-31: every save and recall of
five agents failed while diagnostics() answered healthy. The former tests
replaced the store with a mock, so none of them saw that it dropped its key
and called a method qdrant-client no longer has. These run the real store and
the real clients: an in-memory Qdrant, or a local HTTP server that checks keys.
"""

import asyncio
import json
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).parent))

import sk_agent  # noqa: E402
import sk_agent_memory  # noqa: E402
from qdrant_client import QdrantClient  # noqa: E402
from qdrant_client.http.exceptions import ResponseHandlingException  # noqa: E402
from semantic_kernel import Kernel  # noqa: E402
from semantic_kernel.memory import SemanticTextMemory  # noqa: E402
from sk_agent_config import _parse_config  # noqa: E402

GOOD, BAD = "good-key-value", "bad-key-value"
SIZE = 8


def _vector(text):
    v = [0.0] * SIZE
    for ch in text.lower():
        v[ord(ch) % SIZE] += 1.0
    return v


class _Embeddings:
    async def generate_embeddings(self, texts, **_):
        import numpy as np

        return np.array([_vector(t) for t in texts])


@pytest.fixture
def services():
    """Embeddings and Qdrant on one local port, both asking for GOOD."""
    seen = []

    class Handler(BaseHTTPRequestHandler):
        size = SIZE
        broken = False

        def _answer(self):
            self.rfile.read(int(self.headers.get("content-length") or 0))
            if self.path == "/":  # qdrant-client reads the version here
                return self._send(200, {"title": "qdrant", "version": "1.16.0"})
            bearer = (self.headers.get("authorization") or "").removeprefix("Bearer ")
            key = self.headers.get("api-key") or bearer
            seen.append((self.path, key))
            if key != GOOD:
                return self._send(401, {"error": f"refused {key}"})
            if self.broken:
                return self._send(503, {"error": "overloaded"})
            if self.path.endswith("/embeddings"):
                data = [{"object": "embedding", "index": 0, "embedding": [0.5] * self.size}]
                return self._send(200, {"object": "list", "model": "m", "data": data})
            return self._send(200, {"result": {"exists": False}, "status": "ok", "time": 0})

        do_GET = do_POST = _answer

        def _send(self, code, body):
            raw = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    server.seen, server.handler = seen, Handler
    yield server
    server.shutdown()
    server.server_close()


def _config(port, *, embeddings_key=GOOD, qdrant_key=GOOD, enabled=True):
    host = f"http://127.0.0.1:{port}"
    agents = [
        {
            "id": name,
            "model": "m1",
            "capabilities": ["memory"],
            "memory": {"enabled": enabled},
        }
        for name in ("alpha", "beta")
    ]
    return _parse_config(
        {
            "config_version": 2,
            "models": [{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            "agents": agents,
            "default_agent": "alpha",
            "embeddings": {
                "base_url": f"{host}/v1",
                "api_key": embeddings_key,
                "model_id": "emb",
                "dimensions": SIZE,
            },
            "qdrant": {"url": host, "port": port, "api_key": qdrant_key},
        }
    )


def _diagnose(monkeypatch, config):
    monkeypatch.setattr(sk_agent, "_manager", sk_agent.SKAgentManager(config))
    text = asyncio.run(sk_agent.diagnostics())
    return json.loads(text), text


# --- the memory itself ------------------------------------------------------


def test_the_store_sends_its_key(services):
    port = services.server_address[1]
    store = sk_agent._memory_store(_config(port))
    assert asyncio.run(store.does_collection_exist("c")) is False
    assert services.seen == [("/collections/c/exists", GOOD)]


def test_a_saved_fact_is_recalled_by_its_agent_only():
    client = QdrantClient(location=":memory:")

    def plugin(collection):
        store = sk_agent_memory.AgentQdrantStore(SIZE, "", 0, client=client)
        memory = SemanticTextMemory(storage=store, embeddings_generator=_Embeddings())
        return sk_agent_memory.agent_memory_plugin(memory, collection)

    async def scenario():
        kernel = Kernel()
        alpha, beta = plugin("p-alpha"), plugin("p-beta")

        async def recall(p, ask, **kw):
            return str(await p["recall"].invoke(kernel, ask=ask, **kw))

        assert await recall(alpha, "the door is green") == ""  # nothing saved yet
        await alpha["save"].invoke(kernel, text="the door is green", key="door-colour")
        await alpha["save"].invoke(kernel, text="the door is locked", key="door")
        # A new plugin object: another conversation, after a restart.
        again = plugin("p-alpha")
        assert await recall(again, "the door is green") == "the door is green"
        assert set(
            json.loads(await recall(again, "the door is green", relevance=0.1, limit=5))
        ) == {"the door is green", "the door is locked"}
        # Below the asked relevance, nothing comes back.
        assert await recall(again, "zzz", relevance=0.99) == ""
        # The same key replaces, it does not pile up.
        await alpha["save"].invoke(kernel, text="the door is open", key="door")
        assert client.count("p-alpha").count == 2
        # A concurrent first save creates the collection again: nothing is lost.
        await sk_agent_memory.AgentQdrantStore(
            SIZE, "", 0, client=client
        ).create_collection("p-alpha")
        assert client.count("p-alpha").count == 2
        # The model cannot name another agent's collection.
        assert await recall(beta, "the door is green", collection="p-alpha") == ""

    asyncio.run(scenario())


def test_an_agent_gets_the_two_tools_its_prompt_names(services):
    config = _config(services.server_address[1])
    manager = sk_agent.SKAgentManager(config)
    plugin = asyncio.run(manager._setup_memory(config.agents[0], Kernel()))
    assert plugin.name == "memory"
    assert set(plugin.functions) == {"save", "recall"}
    # Ephemeral and overridden agents take it from here: it must carry the tools.
    assert manager._memory_plugins["alpha"] is plugin
    names = {p.name for p in plugin["save"].metadata.parameters}
    assert names == {"text", "key"}


def test_several_facts_saved_at_once_in_a_new_memory_are_all_kept():
    """Measured on Qdrant 1.21: a collection exists before it takes a point."""

    class Slow:
        def __init__(self):
            self._client, self._ready = QdrantClient(location=":memory:"), False
            # The server takes parallel calls, its in-memory twin does not.
            self._one_by_one = threading.Lock()

        def __getattr__(self, name):
            def call(*args, **kwargs):
                if name == "upsert" and not self._ready:
                    raise RuntimeError("500: no Active replica, please retry")
                with self._one_by_one:
                    answer = getattr(self._client, name)(*args, **kwargs)
                if name == "create_collection":
                    time.sleep(0.2)
                    self._ready = True
                return answer

            return call

    client = Slow()
    store = sk_agent_memory.AgentQdrantStore(SIZE, "", 0, client=client)
    memory = SemanticTextMemory(storage=store, embeddings_generator=_Embeddings())
    plugin = sk_agent_memory.agent_memory_plugin(memory, "p-alpha")

    async def scenario():
        async def save(i):
            await asyncio.sleep(i * 0.02)  # some arrive during the creation
            await plugin["save"].invoke(Kernel(), text=f"fact {i}", key=str(i))

        await asyncio.gather(*[save(i) for i in range(5)])

    asyncio.run(scenario())
    assert client.count("p-alpha").count == 5


def test_a_slow_qdrant_does_not_freeze_the_server():
    """The client is synchronous: called on the loop, it stops everyone."""
    loop_thread = threading.get_ident()
    called_from = {}

    class Recorder:
        def __init__(self, client):
            self._client = client

        def __getattr__(self, name):
            def call(*args, **kwargs):
                called_from.setdefault(name, set()).add(threading.get_ident())
                return getattr(self._client, name)(*args, **kwargs)

            return call

    store = sk_agent_memory.AgentQdrantStore(
        SIZE, "", 0, client=Recorder(QdrantClient(location=":memory:"))
    )
    memory = SemanticTextMemory(storage=store, embeddings_generator=_Embeddings())
    plugin = sk_agent_memory.agent_memory_plugin(memory, "p-alpha")

    async def scenario():
        kernel = Kernel()
        await plugin["save"].invoke(kernel, text="the door is green", key="door")
        await plugin["recall"].invoke(kernel, ask="the door is green")

    asyncio.run(scenario())
    assert {"collection_exists", "create_collection", "scroll", "upsert"} <= set(
        called_from
    )
    assert "query_points" in called_from
    on_the_loop = sorted(n for n, t in called_from.items() if loop_thread in t)
    assert on_the_loop == []


# --- diagnostics ------------------------------------------------------------


def test_diagnostics_says_the_memory_answers(services, monkeypatch):
    data, _ = _diagnose(monkeypatch, _config(services.server_address[1]))
    assert data["memory"] == {
        "state": "ok",
        "agents": ["alpha", "beta"],
        "embeddings": {"state": "ok"},
        "qdrant": {"state": "ok"},
    }
    asked = [path for path, _ in services.seen]
    assert sorted(p for p in asked if "collections" in p) == [
        "/collections/sk-agent-alpha-memory/exists",
        "/collections/sk-agent-beta-memory/exists",
    ]


@pytest.mark.parametrize(
    ("keys", "embeddings", "qdrant"),
    [
        ({"embeddings_key": BAD}, "refused", "ok"),
        ({"qdrant_key": BAD}, "ok", "refused"),
        ({"embeddings_key": BAD, "qdrant_key": BAD}, "refused", "refused"),
    ],
)
def test_diagnostics_names_the_service_that_refuses(
    services, monkeypatch, keys, embeddings, qdrant
):
    """The incident: features said true, the server healthy, both answered 401."""
    port = services.server_address[1]
    data, text = _diagnose(monkeypatch, _config(port, **keys))
    assert data["features"] == {"memory": True, "qdrant": True}
    memory = data["memory"]
    assert memory["state"] == "down"
    assert (memory["embeddings"]["state"], memory["qdrant"]["state"]) == (
        embeddings,
        qdrant,
    )
    for service in ("embeddings", "qdrant"):
        if memory[service]["state"] == "refused":
            assert memory[service]["http_status"] == 401
    # Neither the key nor the address, which an error message would carry.
    assert BAD not in text and GOOD not in text and str(port) not in text


def test_diagnostics_sees_vectors_of_another_size(services, monkeypatch):
    services.handler.size = SIZE * 2
    data, _ = _diagnose(monkeypatch, _config(services.server_address[1]))
    assert data["memory"]["state"] == "down"
    assert data["memory"]["embeddings"] == {
        "state": "wrong_size",
        "expected": SIZE,
        "got": SIZE * 2,
    }


def test_diagnostics_asks_once_and_types_a_server_error(services, monkeypatch):
    services.handler.broken = True
    data, _ = _diagnose(monkeypatch, _config(services.server_address[1]))
    broken = {"state": "http_error", "http_status": 503}
    assert (data["memory"]["embeddings"], data["memory"]["qdrant"]) == (broken, broken)
    # A retry would spend the 5 s and turn the answer into "timeout".
    assert [p for p, _ in services.seen].count("/v1/embeddings") == 1


def test_a_timeout_wrapped_by_qdrant_client_is_a_timeout():
    wrapped = ResponseHandlingException(httpx.ReadTimeout("http://address"))
    assert sk_agent_memory._failure(wrapped) == {"state": "timeout"}


def test_diagnostics_does_not_wait_for_a_silent_service(monkeypatch):
    async def silent():
        await asyncio.sleep(30)

    monkeypatch.setattr(sk_agent_memory, "PROBE_TIMEOUT_S", 0.05)
    assert asyncio.run(sk_agent_memory._probe(silent())) == {"state": "timeout"}


def test_diagnostics_says_a_memory_without_qdrant_is_volatile(services, monkeypatch):
    monkeypatch.setattr(sk_agent, "HAS_QDRANT", False)
    data, _ = _diagnose(monkeypatch, _config(services.server_address[1]))
    assert data["memory"]["state"] == "volatile"


def test_diagnostics_asks_nothing_when_no_agent_has_a_memory(services, monkeypatch):
    config = _config(services.server_address[1], enabled=False)
    data, _ = _diagnose(monkeypatch, config)
    assert data["memory"] == {"state": "not_configured", "agents": []}
    assert services.seen == []
