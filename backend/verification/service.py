"""Local-only multilingual NLI service. Launch with a private Unix socket."""
import argparse
import hashlib
import os
from pathlib import Path

import torch
import uvicorn
from fastapi import FastAPI, HTTPException
from transformers import AutoModelForSequenceClassification, AutoTokenizer

WEIGHTS = "65af59b1ff4450b09ecbf13ca35c840dbf038b26ff8e10e5ea89ca724828ed1e"


def create_app(directory):
    digest = hashlib.sha256()
    with (directory / "model.safetensors").open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    if digest.hexdigest() != WEIGHTS:
        raise ValueError("Unexpected model weights")
    tokenizer = AutoTokenizer.from_pretrained(directory, local_files_only=True, trust_remote_code=False)
    model = AutoModelForSequenceClassification.from_pretrained(
        directory, local_files_only=True, trust_remote_code=False, use_safetensors=True).eval()
    if model.config.id2label != {0: "entailment", 1: "neutral", 2: "contradiction"}:
        raise ValueError("Unexpected model labels")
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    @app.post("/score")
    async def score(pairs: list[tuple[str, str]]):
        if not 1 <= len(pairs) <= 32 or any(len(a) + len(b) > 6000 for a, b in pairs):
            raise HTTPException(422, "Invalid evidence batch")
        result = []
        with torch.inference_mode():
            for start in range(0, len(pairs), 4):
                left, right = zip(*pairs[start:start + 4])
                inputs = tokenizer(list(left), list(right), padding=True, return_tensors="pt")
                if inputs.input_ids.size(1) > model.config.max_position_embeddings:
                    raise HTTPException(422, "Evidence exceeds context")
                result.extend(model(**inputs).logits.softmax(-1).tolist())
        return result
    return app


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("model", type=Path)
    parser.add_argument("socket")
    args = parser.parse_args()
    os.umask(0o077)
    torch.set_num_threads(4)
    uvicorn.run(create_app(args.model), uds=args.socket, access_log=False)
