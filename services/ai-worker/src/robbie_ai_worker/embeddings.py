"""Embedding providers (spec §6.2, §11.2 step 8).

Two providers ship, and the choice between them is a real engineering trade-off rather than
a placeholder:

``hashing``
    Pure standard library. Deterministic, offline, no model download, milliseconds per
    segment. It combines token hashing with character n-grams, so it captures *morphological*
    similarity — ``deadline``/``deadlines``, ``budget``/``budgets``, transposed words, typos —
    which the PostgreSQL ``simple`` text-search configuration misses entirely because it does
    no stemming. It does NOT capture synonymy: ``deadline`` and ``due date`` share no
    characters and will not match.

``sentence-transformers``
    A real semantic model (``all-MiniLM-L6-v2`` by default: 384 dimensions, ~90 MB). Captures
    synonymy and paraphrase. Requires torch, so it is an optional dependency.

The default is ``hashing`` because it makes the whole pipeline runnable and testable with no
model download, in CI and on a laptop. A production installation should set
``ROBBIE_EMBEDDING_PROVIDER=sentence-transformers``. Both emit 384-dimensional L2-normalised
vectors, so switching is a configuration change plus a re-embed (§3.9 — indexes are
reconstructible).
"""

from __future__ import annotations

import hashlib
import math
import os
import re
from abc import ABC, abstractmethod
from itertools import pairwise

DIMENSIONS = 384

_TOKEN_RE = re.compile(r"[a-z0-9]+")


class EmbeddingProvider(ABC):
    """A provider turns text into a fixed-size unit vector."""

    #: Recorded on every vector so a later benchmark can compare models (§12.4).
    model_id: str
    dimensions: int = DIMENSIONS

    @abstractmethod
    def embed(self, texts: list[str]) -> list[list[float]]:
        """Embed a batch. Order of the result matches the order of the input."""


def _l2_normalise(vector: list[float]) -> list[float]:
    """Scale to unit length.

    Cosine distance is only meaningful between unit vectors, and pgvector's ``<=>`` assumes
    it. Skipping this makes longer documents systematically closer to everything.
    """
    norm = math.sqrt(sum(v * v for v in vector))
    if norm == 0.0:
        return vector
    return [v / norm for v in vector]


class HashingEmbeddingProvider(EmbeddingProvider):
    """Feature hashing over tokens and character n-grams.

    The character n-grams are what earn this provider its place. PostgreSQL full-text search
    is configured with ``simple`` (no stemmer), so ``deadline`` and ``deadlines`` are entirely
    different terms to the lexical arm. Overlapping 4-grams make them near-identical here,
    which is a genuine, measurable retrieval gain rather than a stand-in for one.

    Signed hashing (the ``sign`` term below) keeps collisions from accumulating in one
    direction: without it, unrelated features that land in the same bucket always reinforce
    each other and similarity drifts upward across the whole corpus.
    """

    model_id = "hashing-ngram-v1"

    def __init__(self, dimensions: int = DIMENSIONS, ngram_size: int = 4) -> None:
        self.dimensions = dimensions
        self._ngram_size = ngram_size

    def _features(self, text: str) -> list[str]:
        """Whole tokens, character n-grams, and adjacent pairs — each counted once.

        The weighting was measured rather than guessed. Repeating whole tokens (an obvious
        way to say "exact matches matter more") makes ``deadline`` and ``deadlines`` share
        almost nothing, because their token features differ entirely while only their n-grams
        overlap. Counting each feature once puts morphological similarity at ~0.83 cosine and
        unrelated text near 0.0, which is the separation this provider exists to give.
        """
        lowered = text.lower()
        tokens = _TOKEN_RE.findall(lowered)

        features = [f"t:{token}" for token in tokens]

        # Character n-grams within each token, so morphological variants overlap heavily.
        for token in tokens:
            if len(token) <= self._ngram_size:
                features.append(f"g:{token}")
                continue
            for i in range(len(token) - self._ngram_size + 1):
                features.append(f"g:{token[i : i + self._ngram_size]}")

        # Adjacent token pairs, so word order carries a little weight.
        features.extend(f"b:{a}_{b}" for a, b in pairwise(tokens))
        return features

    def embed(self, texts: list[str]) -> list[list[float]]:
        vectors: list[list[float]] = []
        for text in texts:
            vector = [0.0] * self.dimensions
            for feature in self._features(text):
                # SHA-256 truncated, matching packages/domain/src/hashing-embedding.ts.
                # BLAKE2b was the obvious choice and is unusable here: it mixes digest length
                # into its initial state, so blake2b(digest_size=8) has no Node equivalent.
                digest = hashlib.sha256(feature.encode("utf-8")).digest()
                index = int.from_bytes(digest[:4], "big") % self.dimensions
                sign = 1.0 if digest[4] & 1 else -1.0
                vector[index] += sign
            vectors.append(_l2_normalise(vector))
        return vectors


class SentenceTransformerProvider(EmbeddingProvider):
    """A real semantic model. Requires the optional ``sentence-transformers`` extra.

    Imported lazily so the worker starts, and the hashing provider works, without torch
    installed.
    """

    def __init__(
        self,
        model_name: str = "sentence-transformers/all-MiniLM-L6-v2",
        truncate_dim: int | None = None,
        model_id: str | None = None,
    ) -> None:
        """``truncate_dim`` keeps the first N coordinates of a Matryoshka model (Qwen3-Embedding,
        nomic, …) so a 1024-dimensional model fits the 384-wide column; vectors are re-normalised
        by ``encode``. ``model_id`` is what is stored with each vector and what search filters by,
        so it must equal brain-api's ``ROBBIE_EMBEDDING_MODEL_ID`` when they differ from the name.
        """
        try:
            from sentence_transformers import SentenceTransformer
        except ImportError as error:  # pragma: no cover - depends on optional install
            raise RuntimeError(
                "ROBBIE_EMBEDDING_PROVIDER=sentence-transformers requires the 'semantic' "
                "extra: pip install -e '.[semantic]'"
            ) from error

        self._model = SentenceTransformer(model_name, truncate_dim=truncate_dim)
        self.model_id = model_id or model_name
        self.dimensions = int(self._model.get_sentence_embedding_dimension())

        if self.dimensions != DIMENSIONS:
            # The pgvector column is fixed at 384. A mismatch must fail at startup rather
            # than produce vectors the server will reject one job at a time.
            raise RuntimeError(
                f"{model_name} produces {self.dimensions}-dimensional vectors but the "
                f"segment_embeddings column is vector({DIMENSIONS}). Choose a matching model "
                f"or add a column for this dimensionality."
            )

    def embed(self, texts: list[str]) -> list[list[float]]:  # pragma: no cover - optional dep
        vectors = self._model.encode(texts, normalize_embeddings=True)
        return [[float(v) for v in vector] for vector in vectors]


def build_provider(name: str | None = None) -> EmbeddingProvider:
    provider = (name or os.environ.get("ROBBIE_EMBEDDING_PROVIDER", "hashing")).lower()
    if provider == "hashing":
        return HashingEmbeddingProvider()
    if provider in {"sentence-transformers", "sentence_transformers", "st"}:
        model = os.environ.get("ROBBIE_EMBEDDING_MODEL", "sentence-transformers/all-MiniLM-L6-v2")
        dim = os.environ.get("ROBBIE_EMBEDDING_DIM")
        return SentenceTransformerProvider(
            model,
            truncate_dim=int(dim) if dim else None,
            model_id=os.environ.get("ROBBIE_EMBEDDING_MODEL_ID") or None,
        )
    raise RuntimeError(f"Unknown embedding provider: {provider}")
