"""Exercise the installed image on a disposable document without printing join credentials."""
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import urllib.request

with tempfile.TemporaryDirectory() as folder:
    root = pathlib.Path(folder)
    for name in ("art", "state"):
        (root / name).mkdir(mode=0o700)
    cmd = ["docker", "run", "--rm", "-i", "--network=host",
           "--user", f"{os.getuid()}:{os.getgid()}",
           "-v", f"{root}/art:/art", "-v", f"{root}/state:/state", sys.argv[1]]
    with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as proc:
        def rpc(i, method, params):
            msg = dict(jsonrpc="2.0", id=i, method=method, params=params)
            print(json.dumps(msg), file=proc.stdin, flush=True)
            reply = json.loads(proc.stdout.readline())
            assert reply.get("id") == i and "result" in reply, method
            result = reply["result"]
            if result.get("isError"):
                raise RuntimeError(result["content"][0]["text"])
            return result

        def call(i, name, **arguments):
            return rpc(i, "tools/call", dict(name="besprited_" + name, arguments=arguments))

        rpc(1, "initialize", dict(protocolVersion="2025-03-26", capabilities={},
                                  clientInfo=dict(name="smoke", version="1")))
        print('{"jsonrpc":"2.0","method":"notifications/initialized"}', file=proc.stdin, flush=True)
        call(2, "create", filePath="/art/test.aseprite", width=8, height=8)
        painted = rpc(3, "tools/call", {
            "name": "besprited_paint",
            "arguments": dict(frame=0, layer=0, pixels=[dict(x=3, y=4, rgba=[255, 80, 30, 255])]),
            "_meta": {"returnOtelSpans": True},
        })
        spans = painted["_meta"]["otelSpans"]
        assert spans[0]["name"] == "besprited.mcp.paint"
        edit = next(s for s in spans if s["name"] == "besprited.document.paint")
        assert edit["parentSpanId"] == spans[0]["spanId"]
        # The export reader may separately replay this paint under save.
        assert any(s["name"] == "besprited.worker.paint" and s["parentSpanId"] == edit["spanId"]
                   for s in spans)
        call(4, "save")
        status = call(5, "status")["structuredContent"]
        assert status["saved"] == status["revision"] == 1
        editor = call(6, "open_browser", launch=False)["structuredContent"]
        assert editor["joinUrl"].startswith(editor["backend"] + "/local#")
        reader = call(7, "open_browser", launch=False, readOnly=True)["structuredContent"]
        assert reader["backend"] == editor["backend"] and reader["joinUrl"] != editor["joinUrl"]
        grant = call(8, "connect_widget", readOnly=True)["structuredContent"]
        assert grant["backend"] == editor["backend"] and grant["readOnly"] and grant["wsPath"] == "/documents"
        for page in ("/local", "/besprited.js"):
            with urllib.request.urlopen(editor["backend"] + page, timeout=10) as response:
                assert b"bespritedSetTabs" in response.read(), page
        for page in ("/bridge.js", "/besprited.html", "/besprited.wasm", "/besprited.data"):
            with urllib.request.urlopen(editor["backend"] + page, timeout=10) as response:
                assert response.status == 200 and response.read(32), page
        draw = call(9, "lua", source="print(_VERSION); app.activeImage:drawPixel(0,0,Color(1,2,3))", save=True)
        assert draw["structuredContent"]["stdout"] == "Lua 5.4"
        assert draw["structuredContent"]["saved"] == 2
        assert draw["structuredContent"]["changedPixels"] == 1
        imported = call(10, "import_layer", rgbaBase64="AQID/w==", width=1, height=1,
                        x=2, y=2, expectedRevision=2, save=True)
        assert imported["structuredContent"]["saved"] == 3
        assert imported["structuredContent"]["layer"] == 1
        assert imported["structuredContent"]["changedPixels"] == 1
        proc.stdin.close()
        assert proc.wait(timeout=15) == 0
    assert (root / "art/test.aseprite").stat().st_size > 128
print("Verified native create, paint, save, local editor and WebAssembly assets")
