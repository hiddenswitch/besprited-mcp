"""Paired Besprited screens. Only the private Unix listener accepts MCP commands."""

import asyncio
import os
import re
import secrets
import string
import time
from pathlib import Path

from aiohttp import ClientError, ClientSession, TraceConfig, WSMsgType, web

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
HOST = os.environ["BESPRITED_HOST"]
SOCKET = Path(os.environ["BESPRITED_CONTROL"])
BUNDLE = Path(os.environ["BESPRITED_DIR"])
WORKSHOP = Path(os.environ["BESPRITED_ROOT"]) / "server/workshop.html"
screens = {}
grants = {}


class Screen:
    def __init__(self, ws):
        self.ws = ws
        self.docs = {}
        self.key = "".join(
            secrets.choice(string.ascii_uppercase + string.digits) for _ in range(12)
        )

    async def remove(self, doc):
        grant = self.docs.pop(doc, None)
        if grant:
            grants.pop(grant["access"], None)
            for connection in list(grant["peers"]):
                await connection.close(code=1008)

    async def expire(self):
        screens.pop(self.key, None)
        for doc in list(self.docs):
            await self.remove(doc)
        await self.ws.close()


async def screen(request):
    if len(screens) >= 128:
        raise web.HTTPServiceUnavailable()
    ws = web.WebSocketResponse(heartbeat=25, max_msg_size=512)
    await ws.prepare(request)
    s = Screen(ws)
    screens[s.key] = s
    loop = asyncio.get_running_loop()
    s.expiry = loop.call_later(300, lambda: asyncio.create_task(s.expire()))
    try:
        await ws.send_json({"pair": s.key})
        async for message in ws:
            if message.type != WSMsgType.TEXT or message.data not in s.docs:
                break
            await s.remove(message.data)
    finally:
        s.expiry.cancel()
        await s.expire()
    return ws


async def control(request):
    start = time.time_ns()
    data = await request.json()
    carrier = data.pop("_otel", None)

    def reply(result):
        # The private control socket returns timing to MCP only. Never bind
        # a caller's context to a persistent screen or its other peers.
        if isinstance(carrier, dict) and isinstance(carrier.get("traceparent"), str):
            result["_otel"] = [
                {
                    "name": "besprited.gateway.control",
                    "spanId": secrets.token_hex(8),
                    "startTimeUnixNano": str(start),
                    "endTimeUnixNano": str(time.time_ns()),
                }
            ]
        return web.json_response(result)

    key = data["frontend"]
    s = screens.get(key)
    if not s or s.ws.closed:
        raise web.HTTPNotFound(
            text="Screen unavailable. Check the code or reload the page."
        )
    action = data["action"]
    if action == "disconnect":
        await s.expire()
        return reply({"disconnected": True})
    doc = data["document"]
    if action == "close":
        await s.remove(doc)
        await s.ws.send_json({"close": doc})
    elif action == "show":
        if not (
            re.fullmatch(r"http://127\.0\.0\.1:[0-9]{1,5}", data["origin"])
            and re.fullmatch(r"[a-f0-9]{64}", doc)
            and re.fullmatch(r"[-_a-zA-Z0-9]{43}", data["token"])
        ):
            raise web.HTTPBadRequest()
        if len(s.docs) >= 16 and doc not in s.docs:
            raise web.HTTPConflict(text="Close a document before adding another.")
        if not key.startswith("screen-"):
            screens.pop(key)
            s.key = "screen-" + secrets.token_hex(16)
            screens[s.key] = s
            s.expiry.cancel()
            s.expiry = asyncio.get_running_loop().call_later(
                28800, lambda: asyncio.create_task(s.expire())
            )
        if doc in s.docs and s.docs[doc]["readOnly"] != data.get("readOnly", False):
            raise web.HTTPConflict(text="Close the tab before changing its access.")
        if doc not in s.docs:
            access = secrets.token_urlsafe(32)
            grant = {
                "access": access,
                "peers": set(),
                "document": doc,
                "name": data["name"],
                "origin": data["origin"],
                "token": data["token"],
                "readOnly": data.get("readOnly", False),
            }
            grants[access] = s.docs[doc] = grant
        await s.ws.send_json(
            {"document": doc, "name": data["name"], "access": s.docs[doc]["access"]}
        )
    else:
        raise web.HTTPBadRequest()
    return reply({"frontend": s.key, "documents": [g["name"] for g in s.docs.values()]})


async def relay(src, dst):
    # Preserve per-message _otel carriers and reply records verbatim. HTTP
    # upgrade headers belong to the connection, not individual operations.
    async for msg in src:
        if msg.type == WSMsgType.TEXT:
            await dst.send_str(msg.data)
        elif msg.type == WSMsgType.BINARY:
            await dst.send_bytes(msg.data)
        else:
            break


async def reject_redirect(*args):
    raise ValueError("Document workers must not redirect")


async def document(request):
    ws = web.WebSocketResponse(
        protocols=("besprited.v1",), max_msg_size=64 << 20, heartbeat=25, compress=False
    )
    await ws.prepare(request)
    close_code = 1008
    try:
        first = await ws.receive(timeout=8)
        if first.type != WSMsgType.TEXT or len(first.data) > 4096:
            return ws
        hello = first.json()
        grant = grants.get(hello["token"])
        if not grant or grant["document"] != hello["document"]:
            return ws
        grant["peers"].add(ws)
        close_code = 1000
        try:
            trace = TraceConfig()
            trace.on_request_redirect.append(reject_redirect)
            async with (
                ClientSession(trace_configs=[trace]) as client,
                client.ws_connect(
                    grant["origin"] + "/documents",
                    protocols=("besprited.v1",),
                    max_msg_size=64 << 20,
                ) as peer,
            ):
                hello["token"] = grant["token"]
                await peer.send_json(hello)
                tasks = [
                    asyncio.create_task(relay(a, b))
                    for a, b in ((ws, peer), (peer, ws))
                ]
                try:
                    await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                finally:
                    for task in tasks:
                        task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)
                if peer.close_code and 1000 <= peer.close_code <= 4999 and peer.close_code not in (1005, 1006, 1015):
                    close_code = peer.close_code
        finally:
            grant["peers"].discard(ws)
    except (ClientError, TimeoutError, KeyError, TypeError, ValueError, OSError):
        close_code = 1011
    finally:
        if not ws.closed:
            await ws.close(code=close_code)
    return ws


def public():
    app = web.Application()
    template = WORKSHOP.read_text()
    marker = "  addTab(firstJoin,true);"
    if template.count(marker) != 1:
        raise RuntimeError("Unsupported Besprited workshop template")
    page = template.replace(marker, (HERE / "screen.js").read_text())
    page = page.replace('<form id="login">', '<form id="login" hidden>')
    assets = {"/bridge.js": ROOT / "dist/browser.js"}
    for ext in ("html", "js", "wasm", "data"):
        assets["/besprited." + ext] = BUNDLE / ("besprited." + ext)

    async def route(request):
        if request.host != HOST:
            raise web.HTTPForbidden()
        path = request.path
        if path in ("/screen", "/documents"):
            if request.headers.getall("Origin", []) != ["https://" + HOST]:
                raise web.HTTPForbidden()
            return await (screen if path == "/screen" else document)(request)
        if path == "/":
            raise web.HTTPFound("/local")
        if path == "/local":
            response = web.Response(text=page, content_type="text/html")
        elif path in assets:
            response = web.FileResponse(assets[path])
            if path.endswith(".data"):
                response.content_type = "application/octet-stream"
        else:
            raise web.HTTPNotFound()
        response.headers.update(
            {
                "Cross-Origin-Opener-Policy": "same-origin",
                "Cross-Origin-Embedder-Policy": "require-corp",
                "Cross-Origin-Resource-Policy": "same-origin",
                "Referrer-Policy": "no-referrer",
                # Revalidate the shared editor bundle when another tab opens.
                # The pairing page and live document grants are never cached.
                "Cache-Control": "private, no-cache"
                if path in assets
                else "private, no-store",
                "Strict-Transport-Security": "max-age=31536000",
                "X-Content-Type-Options": "nosniff",
                "Content-Security-Policy": "default-src 'self'; connect-src 'self' wss://"
                + HOST
                + "; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; style-src 'unsafe-inline'; "
                "worker-src 'self' blob:; img-src 'self' data: blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
            }
        )
        return response

    app.router.add_get("/{tail:.*}", route)
    return app


async def main():
    os.umask(0o077)
    internal = web.Application(client_max_size=8192)
    internal.router.add_post("/control", control)
    admin = web.AppRunner(internal, access_log=None)
    gateway = web.AppRunner(public(), access_log=None)
    await admin.setup()
    await gateway.setup()
    SOCKET.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if SOCKET.exists() or SOCKET.is_symlink():
        SOCKET.unlink()
    await web.UnixSite(admin, str(SOCKET)).start()
    await web.TCPSite(
        gateway, os.environ["BESPRITED_BIND"], int(os.environ["BESPRITED_PORT"])
    ).start()
    await asyncio.Event().wait()


if __name__ == "__main__":
    asyncio.run(main())
