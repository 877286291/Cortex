"""Render scanned pages in a separate process (PDFium is not thread-safe)."""
import json
import os
import subprocess
import sys

import pypdfium2 as pdfium


def recognize(data, pages):
    result = {}
    with pdfium.PdfDocument(data) as doc:
        for number in pages:
            page = doc[number - 1]
            scale = min(3, 2600 / max(page.get_size()))
            bitmap = page.render(scale=scale, grayscale=True)
            image = bitmap.to_pil()
            raw = f"P5\n{image.width} {image.height}\n255\n".encode() + image.convert("L").tobytes()
            proc = subprocess.run(
                ["tesseract", "stdin", "stdout", "-l", "chi_sim+eng", "--psm", "6"],
                input=raw, capture_output=True, check=True, timeout=15,
                env={**os.environ, "OMP_THREAD_LIMIT": "1"},
            )
            result[number] = proc.stdout.decode().strip()
            bitmap.close()
            page.close()
    return result


if __name__ == "__main__":
    print(json.dumps(recognize(sys.stdin.buffer.read(), json.loads(sys.argv[1]))))
