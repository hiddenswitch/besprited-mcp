import { openDocumentTransport, type DocumentEndpoint, networkOperations } from "./browser";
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
    true,
  );
  const initial = await rpc.ready;
  revision = initial.revision;
  return {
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
