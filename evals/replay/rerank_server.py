"""A minimal `/v1/rerank` server for cross-encoder experiments (Cohere / Jina / TEI wire format).

    python rerank_server.py /path/to/model-snapshot 8082

Serves either a Qwen3-Reranker snapshot (a causal LM scored by P("yes") against P("no"), the way
its model card prescribes) or any sentence-transformers CrossEncoder such as bge-reranker-v2-m3.
It is a measuring tool, not a deployable service: no auth, no request limits, localhost only.

    POST /v1/rerank   {"query": "...", "documents": ["...", ...]}
    ->                {"results": [{"index": 0, "relevance_score": 0.93}, ...]}   (input order)
"""

from __future__ import annotations

import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock

import torch

MODEL_PATH, PORT = sys.argv[1], int(sys.argv[2])
MAX_LENGTH = 1024
BATCH = 4
INSTRUCTION = "Given a question about a past conversation, judge whether the passage answers it"
LOCK = Lock()  # one GPU, one request at a time

if "Qwen3-Reranker" in MODEL_PATH:
    from transformers import AutoModelForCausalLM, AutoTokenizer

    tokenizer = AutoTokenizer.from_pretrained(MODEL_PATH, padding_side="left")
    model = (
        AutoModelForCausalLM.from_pretrained(MODEL_PATH, torch_dtype=torch.float16)
        .cuda()
        .eval()
    )
    yes_id = tokenizer.convert_tokens_to_ids("yes")
    no_id = tokenizer.convert_tokens_to_ids("no")
    prefix = (
        "<|im_start|>system\nJudge whether the Document meets the requirements based on the Query "
        'and the Instruct provided. Note that the answer can only be "yes" or "no".<|im_end|>\n'
        "<|im_start|>user\n"
    )
    suffix = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"
    prefix_ids = tokenizer.encode(prefix, add_special_tokens=False)
    suffix_ids = tokenizer.encode(suffix, add_special_tokens=False)

    @torch.no_grad()
    def score(query: str, documents: list[str]) -> list[float]:
        out: list[float] = []
        for start in range(0, len(documents), BATCH):
            texts = [
                f"<Instruct>: {INSTRUCTION}\n<Query>: {query}\n<Document>: {doc}"
                for doc in documents[start : start + BATCH]
            ]
            body = tokenizer(
                texts,
                padding=False,
                truncation="longest_first",
                return_attention_mask=False,
                max_length=MAX_LENGTH - len(prefix_ids) - len(suffix_ids),
            )
            body["input_ids"] = [prefix_ids + ids + suffix_ids for ids in body["input_ids"]]
            batch = tokenizer.pad(body, padding=True, return_tensors="pt").to("cuda")
            # Only the last position is read; asking for every position would materialise
            # batch x length x vocabulary logits (gigabytes) for nothing.
            logits = model(**batch, logits_to_keep=1).logits[:, -1, :]
            pair = torch.stack([logits[:, no_id], logits[:, yes_id]], dim=1)
            out.extend(torch.log_softmax(pair.float(), dim=1)[:, 1].exp().tolist())
        return out

else:
    from sentence_transformers import CrossEncoder

    encoder = CrossEncoder(MODEL_PATH, device="cuda", max_length=MAX_LENGTH)

    def score(query: str, documents: list[str]) -> list[float]:
        return [
            float(s)
            for s in encoder.predict(
                [(query, d) for d in documents], batch_size=BATCH, activation_fn=torch.nn.Sigmoid()
            )
        ]


class Handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:  # noqa: N802 - http.server API
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        with LOCK:
            scores = score(body["query"], body["documents"])
        payload = json.dumps(
            {"results": [{"index": i, "relevance_score": s} for i, s in enumerate(scores)]}
        ).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *_: object) -> None:
        pass


ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()  # noqa: S104 - container-only
