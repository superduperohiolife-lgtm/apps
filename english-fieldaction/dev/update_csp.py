#!/usr/bin/env python3
"""index.html の CSP（script-src）を、埋め込みスクリプトの SHA-256 に合わせて書き換える。
スクリプトを編集したら必ず実行：python3 dev/update_csp.py index.html"""
import base64, hashlib, re, sys

path = sys.argv[1] if len(sys.argv) > 1 else "index.html"
html = open(path, encoding="utf-8", newline="").read()
scripts = re.findall(r"<script>(.*?)</script>", html, re.S)
if len(scripts) != 1:
    sys.exit("埋め込みスクリプトは1つだけの前提")
h = base64.b64encode(hashlib.sha256(scripts[0].encode("utf-8")).digest()).decode()
new = re.sub(r"script-src 'sha256-[^']*'", f"script-src 'sha256-{h}'", html)
open(path, "w", encoding="utf-8", newline="\n").write(new)
print("sha256-" + h)
