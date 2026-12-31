#!/usr/bin/env python3
"""The vector memory of an agent, and its health (roo-extensions#6019).

Measured on ai-01 on 2026-12-31: five agents had a memory configured, every
save and recall failed, and diagnostics() answered healthy. Two refused keys
were the visible half. Behind them, semantic-kernel's QdrantMemoryStore could
not have worked with valid ones:

- it accepts ``api_key`` in its ``**kwargs`` and never hands it to the client;
- it calls ``QdrantClient.search``, which current qdrant-client no longer has.

Both are repaired here by overriding the methods concerned; the payload format
is semantic-kernel's, so a collection it wrote stays readable.
"""

from __future__ import annotations

import asyncio
import json
from typing import Annotated, Any

import httpx
import openai
from semantic_kernel.functions import KernelPlugin, kernel_function
from semantic_kernel.memory.memory_record import MemoryRecord

try:
    from qdrant_client import QdrantClient
    from qdrant_client import models as qdrant_models
    from semantic_kernel.connectors.memory_stores.qdrant.qdrant_memory_store import (
        QdrantMemoryStore,
    )

    HAS_QDRANT = True
except ImportError:
    # Without qdrant-client an agent still remembers, until the restart.
    QdrantMemoryStore = object
    HAS_QDRANT = False

PROBE_TIMEOUT_S = 5.0


class AgentQdrantStore(QdrantMemoryStore):
    """semantic-kernel's Qdrant store, with its key and a search that exists.

    The client is synchronous. Each call leaves the event loop, or a slow
    Qdrant would freeze every conversation of the server.
    """

    def __init__(
        self,
        vector_size: int,
        url: str,
        port: int,
        api_key: str | None = None,
        client: QdrantClient | None = None,
    ) -> None:
        # Not super().__init__(): it builds the client without the key.
        self._qdrantclient = client or QdrantClient(
            url=url, port=port, api_key=api_key
        )
        self._default_vector_size = vector_size
        self._creation = asyncio.Lock()

    async def _exists(self, collection_name: str) -> bool:
        return await asyncio.to_thread(
            self._qdrantclient.collection_exists, collection_name
        )

    async def does_collection_exist(self, collection_name: str) -> bool:
        # A collection exists before it takes a point. Qdrant 1.21 answers 500
        # to a save sent meanwhile, and a model saves several facts at once.
        async with self._creation:
            return await self._exists(collection_name)

    async def upsert(self, collection_name: str, record: MemoryRecord) -> str:
        point = await self._convert_from_memory_record(
            collection_name=collection_name, record=record
        )
        # wait=True: a refused or failed write raises here.
        await asyncio.to_thread(
            self._qdrantclient.upsert,
            collection_name=collection_name,
            points=[point],
            wait=True,
        )
        return point.id

    async def create_collection(self, collection_name: str) -> None:
        # The parent RE-creates: of two first saves at the same time, the
        # second one dropped the collection the first had just filled.
        async with self._creation:
            if await self._exists(collection_name):
                return
            try:
                await asyncio.to_thread(
                    self._qdrantclient.create_collection,
                    collection_name=collection_name,
                    vectors_config=qdrant_models.VectorParams(
                        size=self._default_vector_size,
                        distance=qdrant_models.Distance.COSINE,
                    ),
                )
            except Exception:
                # Another process was faster.
                if not await self._exists(collection_name):
                    raise

    async def get_nearest_matches(
        self,
        collection_name: str,
        embedding: Any,
        limit: int,
        min_relevance_score: float,
        with_embeddings: bool = False,
    ) -> list[tuple[MemoryRecord, float]]:
        # An agent may recall before it ever saved: nothing known, not an error.
        if not await self.does_collection_exist(collection_name):
            return []
        found = await asyncio.to_thread(
            self._qdrantclient.query_points,
            collection_name=collection_name,
            query=[float(x) for x in embedding],
            limit=limit,
            score_threshold=min_relevance_score,
            with_payload=True,
            with_vectors=with_embeddings,
        )
        return [
            (
                MemoryRecord(
                    is_reference=p.payload["_is_reference"],
                    external_source_name=p.payload["_external_source_name"],
                    id=p.payload["_id"],
                    description=p.payload["_description"],
                    text=p.payload["_text"],
                    additional_metadata=p.payload["_additional_metadata"],
                    embedding=p.vector,
                    key=p.id,
                    timestamp=p.payload["_timestamp"],
                ),
                p.score,
            )
            for p in found.points
        ]

    async def _get_existing_record_by_payload_id(
        self, collection_name: str, payload_id: str, with_embedding: bool = False
    ) -> Any | None:
        # Exact match. The parent matches text, which on an unindexed field is
        # a substring: saving "door" would overwrite "door-colour".
        points, _ = await asyncio.to_thread(
            self._qdrantclient.scroll,
            collection_name=collection_name,
            scroll_filter=qdrant_models.Filter(
                must=[
                    qdrant_models.FieldCondition(
                        key="_id", match=qdrant_models.MatchValue(value=payload_id)
                    )
                ]
            ),
            limit=1,
            with_payload=True,
            with_vectors=with_embedding,
        )
        return points[0] if points else None


class _AgentMemory:
    """save / recall on ONE collection: the agent's own.

    semantic-kernel's TextMemoryPlugin leaves the collection to the model
    ("generic" by default). All agents then share it, and the model could name
    any collection the key opens, the fleet's search index included.
    """

    def __init__(self, memory: Any, collection: str) -> None:
        self._memory = memory
        self._collection = collection

    @kernel_function(name="recall", description="Recall facts from the long term memory")
    async def recall(
        self,
        ask: Annotated[str, "The information to retrieve"],
        relevance: Annotated[
            float, "The relevance score, from 0.0 to 1.0; 1.0 means perfect match"
        ] = 0.75,
        limit: Annotated[int, "The maximum number of relevant memories to recall"] = 1,
    ) -> str:
        """Return the nearest memory, a JSON list when limit > 1, or ""."""
        found = await self._memory.search(
            collection=self._collection,
            query=ask,
            limit=limit,
            min_relevance_score=relevance,
        )
        if not found:
            return ""
        if limit == 1:
            return found[0].text
        return json.dumps([r.text for r in found], ensure_ascii=False)

    @kernel_function(name="save", description="Save a fact to the long term memory")
    async def save(
        self,
        text: Annotated[str, "The information to save"],
        key: Annotated[str, "The unique key to associate with the information"],
    ) -> None:
        """Save a fact; the same key replaces the previous text."""
        await self._memory.save_information(
            collection=self._collection, text=text, id=key
        )


def agent_memory_plugin(memory: Any, collection: str) -> KernelPlugin:
    """The tools ``memory-save`` and ``memory-recall`` the agent prompt names."""
    return KernelPlugin.from_object("memory", _AgentMemory(memory, collection))


# ---------------------------------------------------------------------------
# Health: configured is not the same as answering
# ---------------------------------------------------------------------------


def _failure(exc: BaseException) -> dict[str, Any]:
    """Type a failure. Never the message: it can carry a URL or a key."""
    exc = getattr(exc, "source", exc)  # qdrant-client wraps the httpx error
    code = getattr(exc, "status_code", None)
    if code in (401, 403):
        return {"state": "refused", "http_status": code}
    if isinstance(code, int):
        return {"state": "http_error", "http_status": code}
    if isinstance(
        exc,
        (
            TimeoutError,
            asyncio.TimeoutError,
            httpx.TimeoutException,
            openai.APITimeoutError,
        ),
    ):
        return {"state": "timeout"}
    return {"state": "failed", "error_type": type(exc).__name__}


async def _probe(check: Any) -> dict[str, Any]:
    try:
        return await asyncio.wait_for(check, PROBE_TIMEOUT_S)
    except Exception as exc:
        return _failure(exc)


async def memory_health(
    make_store: Any,
    make_client: Any,
    model_id: str,
    dimensions: int,
    collections: list[str],
) -> dict[str, dict[str, Any]]:
    """Ask both services what a real save asks them, with the same clients.

    One real embedding, because a model that answers with another size breaks
    every save; then each collection by name, because a key can be scoped.
    """

    async def embeddings() -> dict[str, Any]:
        async with make_client() as client:
            answer = await client.with_options(max_retries=0).embeddings.create(
                model=model_id, input="ping"
            )
        size = len(answer.data[0].embedding)
        if size != dimensions:
            return {"state": "wrong_size", "expected": dimensions, "got": size}
        return {"state": "ok"}

    def ask_store() -> dict[str, Any]:
        if make_store is None:
            return {"state": "volatile"}  # no qdrant-client: lost at restart
        client = make_store()._qdrantclient
        try:
            for name in collections:
                client.collection_exists(name)
        finally:
            client.close()
        return {"state": "ok"}

    emb, store = await asyncio.gather(
        _probe(embeddings()), _probe(asyncio.to_thread(ask_store))
    )
    return {"embeddings": emb, "qdrant": store}
