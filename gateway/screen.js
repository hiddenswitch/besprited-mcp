  // Runs inside the local workshop's tab scope. Only the server can assign a document.
  join.hidden = leave.hidden = true;
  const panel = document.createElement("section");
  panel.style.cssText = "margin:auto;text-align:center;padding:1.75rem;max-width:26rem;line-height:1.5;background:#302f36;border:1px solid #545059;border-radius:1rem";
  panel.innerHTML = '<h1>Besprited</h1><p>Send this code to your MCP operator to open a document here.</p><strong style="display:block;user-select:all;font:bold clamp(1rem,5vw,1.6rem) monospace;letter-spacing:.08em;background:#202022;color:#ffda93;border-radius:.4rem;padding:.8em"></strong><p>Expires in five minutes. Keep this page open.</p>';
  main.before(panel);
  header.hidden = main.hidden = true;
  const channel = new WebSocket("wss://" + location.host + "/screen");
  const disconnect = document.createElement("button");
  disconnect.textContent = "Disconnect";
  disconnect.onclick = () => channel.close();
  header.append(disconnect);

  function removeTab(id) {
    const index = tabs.findIndex(t => t.dataset.doc === id);
    if (index < 0) return;
    const entry = sessions.get(id);
    entry?.session?.close();
    entry?.frame.remove();
    endpoints.delete(id);
    sessions.delete(id);
    tabs.splice(index, 1)[0].remove();
    if (active !== id) {
      syncEditorTabs();
      return;
    }
    active = undefined;
    syncEditorTabs();
    if (tabs.length) select(tabs[Math.min(index, tabs.length - 1)]);
    else {
      revisions.hidden = copyButton.hidden = leave.hidden = true;
      structure.disabled = save.disabled = true;
      save.onclick = null;
      notice.textContent = "Connected · waiting for MCP to open a document";
    }
  }
  leave.onclick = () => closeFromEditor(active);
  closeFromEditor = id => {
    const entry = sessions.get(id);
    if ((!entry?.opened || entry.offline || entry.progress?.pending) &&
        !confirm("Edits may still be pending. Close this tab?")) return;
    channel.send(id);
    removeTab(id);
  };
  channel.onmessage = e => {
    const msg = JSON.parse(e.data);
    if (msg.pair) {
      panel.querySelector("strong").textContent = msg.pair;
      return;
    }
    if (msg.close) return removeTab(msg.close);
    panel.remove();
    header.hidden = main.hidden = leave.hidden = false;
    const id = msg.document;
    let tab = tabs.find(t => t.dataset.doc === id);
    if (!tab) {
      tab = document.createElement("button");
      tab.dataset.doc = id;
      tab.textContent = msg.name;
      tab.onclick = () => select(tab);
      tabs.push(tab);
      header.insertBefore(tab, join);
      endpoints.set(id, {url: "wss://" + location.host + "/documents", document: id, token: msg.access});
    }
    select(tab);
  };
  channel.onclose = () => {
    for (const item of sessions.values()) item.session?.close();
    document.body.replaceChildren();
    const retry = document.createElement("button");
    retry.textContent = "Disconnected · get a new pairing code";
    retry.onclick = () => location.reload();
    document.body.append(retry);
  };
