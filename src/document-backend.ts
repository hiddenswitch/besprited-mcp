import { prepareImport, type ImportReply } from "./import-layer";
import type { LuaReply } from "./lua";
import { requestTrace } from "./telemetry";
import { copySharedRegion, openDocumentTransport, type DocumentEndpoint, networkOperations } from "./document-transport";
import type { BespritedMcpBackend } from "./mcp";

export async function createDocumentBackend(
  endpoint: DocumentEndpoint,
): Promise<BespritedMcpBackend> {
  let revision = 0;
  const rpc = openDocumentTransport(
    endpoint,
    (c) => {
      revision = c.revision;
    },
    () => {},
    true, requestTrace,
  );
  const initial = await rpc.ready;
  revision = initial.revision;
  return {
    importLayer: initial.rights.includes("edit") ? async (request) => {
      const base = revision;
      if (request.save && !initial.rights.includes("export")) throw Error("Export denied");
      // Capture the target and revision before opening the file. Only pixels
      // and layer properties travel to the document service.
      const image = await prepareImport(request);
      const reply = await rpc.request({
        action: "import-layer", ...image, expectedRevision: request.expectedRevision ?? base,
      }, base) as ImportReply & { duplicate?: boolean };
      if (reply.duplicate)
        throw Error("Image already committed at revision " + reply.revision + ". Capture again without reimporting.");
      const { revision: committed, baseRevision, frame, width, height, before, after, layer, layerName } = reply;
      const result: ImportReply = {
        document: endpoint.document, revision: committed, baseRevision, frame, width, height, before, after,
        layer, layerName, importWidth: image.width, importHeight: image.height, x: image.x, y: image.y,
        mode: image.mode, created: image.createLayer,
      };
      if (request.save) {
        try {
          result.saved = (await rpc.request({ action: "save", expectedRevision: committed }, revision)).saved;
        } catch (err) {
          result.saveError = "Image committed at revision " + committed + ". Retry save only. " + String(err);
        }
      }
      return result;
    } : undefined,
    runLua: initial.rights.includes("script") ? async ({ save, expectedRevision, ...args }) => {
      if (save && !initial.rights.includes("export")) throw Error("Export denied");
      const result = await rpc.request({
        action: "lua", ...args, expectedRevision: expectedRevision ?? revision,
      }, revision) as LuaReply & { duplicate?: boolean; saveRequested?: boolean };
      if (result.duplicate)
        throw Error("Lua already committed at revision " + result.revision + ". Capture again without rerunning.");
      if (save || result.saveRequested) {
        try {
          result.saved = (await rpc.request({ action: "save", expectedRevision: result.revision }, revision)).saved;
        } catch (err) {
          result.saveError = "Lua completed at revision " + result.revision + ". Retry save only. " + String(err);
        }
      }
      const { revision: committed, baseRevision, saved, saveError, stdout, frame, width, height, before, after, exports } = result;
      return { document: endpoint.document, revision: committed, baseRevision, saved, saveError, stdout, frame, width, height, before, after, exports };
    } : undefined,
    async copyRegion({ sourceDocument, sourceGeneration, ...options }) {
      if (!sourceDocument || typeof sourceDocument !== "string" || sourceDocument === endpoint.document)
        throw new Error("Specify a different source document ID");
      // Never accept a URL, path or credential from a tool argument.
      const source = openDocumentTransport(
        { url: endpoint.url, token: endpoint.token, document: sourceDocument },
        () => {}, () => {}, true, requestTrace,
      );
      try {
        const joined = await source.ready;
        if (sourceGeneration !== undefined && joined.generation !== sourceGeneration)
          throw new Error("Source document replaced");
        const result = await copySharedRegion(
          intent => source.request(intent, joined.revision),
          intent => rpc.request(intent, revision),
          options,
        );
        return { ...result, sourceDocument, sourceGeneration: joined.generation, document: endpoint.document };
      } finally {
        source.close();
      }
    },
    exportDocument: initial.rights.includes("export") ? async (options) => {
      const reply = await rpc.request({
        action: "export",
        format: options.format,
        ...(options.layer !== undefined ? { layer: options.layer } : {}),
        ...(options.expectedRevision !== undefined ? { expectedRevision: options.expectedRevision } : {}),
        ...(options.minimumRevision !== undefined ? { minimumRevision: options.minimumRevision } : {}),
      }, revision);
      return {
        document: endpoint.document,
        revision: reply.revision,
        format: reply.format ?? options.format,
        mimeType: reply.mimeType ?? "application/octet-stream",
        extension: reply.extension ?? "",
        byteLength: reply.byteLength ?? 0,
        bytesBase64: reply.bytesBase64 ?? "",
        ...(reply.tileWidth !== undefined ? { tileWidth: reply.tileWidth } : {}),
        ...(reply.tileHeight !== undefined ? { tileHeight: reply.tileHeight } : {}),
        ...(reply.tileCount !== undefined ? { tileCount: reply.tileCount } : {}),
      };
    } : undefined,
    exportSheet: initial.rights.includes("export") ? async (options) => {
      const { sheetOutputPath: _s, dataOutputPath: _d, ...rpcOpts } = options;
      const reply = await rpc.request({ action: "export-sheet", ...rpcOpts }, revision);
      return {
        document: endpoint.document,
        revision: reply.revision,
        width: reply.width ?? 0,
        height: reply.height ?? 0,
        byteLength: reply.byteLength ?? 0,
        pngBase64: reply.pngBase64 ?? "",
        dataJson: reply.dataJson ?? "{}",
      };
    } : undefined,
    async getStatus() {
      return {
        document: endpoint.document,
        ...(await rpc.request({ action: "status" }, revision)),
      };
    },
    async close() {
      rpc.close();
    },
    executeOperation: networkOperations(endpoint, initial.meta, (intent) =>
      rpc.request(intent, revision),
    ),
  };
}
