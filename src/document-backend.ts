import { requestTrace } from "./telemetry";
import { copySharedRegion, openDocumentTransport, type DocumentEndpoint, networkOperations } from "./browser";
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
