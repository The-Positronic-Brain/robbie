"""Tests for the hashing embedding provider.

The property that matters is not "produces numbers" but "puts morphological variants close
together and unrelated text far apart" — that is the specific gain this provider offers over
the lexical arm, and the reason the hybrid benchmark can beat the lexical baseline.
"""

from __future__ import annotations

import math

from robbie_ai_worker.embeddings import DIMENSIONS, HashingEmbeddingProvider


def cosine(a: list[float], b: list[float]) -> float:
    return sum(x * y for x, y in zip(a, b))


provider = HashingEmbeddingProvider()


def test_dimensions_match_the_database_column() -> None:
    (vector,) = provider.embed(["hello world"])
    assert len(vector) == DIMENSIONS


def test_vectors_are_unit_length() -> None:
    # pgvector's cosine operator assumes it; without normalisation, long documents drift
    # closer to everything.
    (vector,) = provider.embed(["a moderately long piece of text about budgets"])
    assert math.isclose(math.sqrt(sum(v * v for v in vector)), 1.0, rel_tol=1e-6)


def test_deterministic() -> None:
    # Re-embedding must not change a stored vector, or benchmark runs stop being comparable.
    first, second = (
        provider.embed(["the deadline is in March"]),
        provider.embed(["the deadline is in March"]),
    )
    assert first == second


def test_identical_text_is_maximally_similar() -> None:
    a, b = provider.embed(["reciprocal rank fusion", "reciprocal rank fusion"])
    assert math.isclose(cosine(a, b), 1.0, rel_tol=1e-6)


def test_morphological_variants_are_close() -> None:
    """The specific gain over PostgreSQL's `simple` configuration, which does no stemming.

    To the lexical arm these are two unrelated terms. Measured cosine here is ~0.83.
    """
    singular, plural = provider.embed(["the project deadline", "the project deadlines"])
    assert cosine(singular, plural) > 0.8


def test_unrelated_text_is_far_apart() -> None:
    budget, weather = provider.embed(
        ["the client budget was raised to ninety thousand", "penguins migrate across antarctic ice"]
    )
    assert cosine(budget, weather) < 0.3


def test_related_text_beats_unrelated_text() -> None:
    query, related, unrelated = provider.embed(
        [
            "retrieval engine ranking",
            "the retrieval engine ranks results",
            "lunch options near the office",
        ]
    )
    assert cosine(query, related) > cosine(query, unrelated)


def test_typo_tolerance() -> None:
    """Character n-grams survive a transposition; exact-token search does not."""
    correct, typo = provider.embed(["reciprocal rank fusion", "reciprocal rnak fusion"])
    assert cosine(correct, typo) > 0.7  # measured ~0.75


def test_empty_text_does_not_crash() -> None:
    (vector,) = provider.embed([""])
    assert len(vector) == DIMENSIONS


def test_batch_order_is_preserved() -> None:
    vectors = provider.embed(["alpha", "beta", "gamma"])
    assert len(vectors) == 3
    assert vectors[0] == provider.embed(["alpha"])[0]
