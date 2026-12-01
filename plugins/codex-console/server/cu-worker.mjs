import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CuError, capability, registerCuTools, workerTools } from './cu-contract.mjs';

async function main() {
  const portText = process.env.CODEX_CU_WORKER_PORT ?? '';
  const port = Number(portText);
  const token = capability.safeParse(process.env.CODEX_CU_WORKER_TOKEN);
  if (!/^\d{4,5}$/.test(portText) || !Number.isInteger(port) || port < 1024 || port > 65535 || !token.success) {
    throw new CuError('config_invalid', 'The CU worker entry requires a valid relay port and task credential.');
  }
  const server = new McpServer({ name: 'cu-worker', version: '2.0.1' });
  registerCuTools(server, workerTools, async (name, args) => {
    let response;
    let body;
    try {
      response = await fetch(`http://127.0.0.1:${port}/cu/worker`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token.data}` },
        body: JSON.stringify({ name, args }),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      body = await response.json();
    } catch {
      throw new CuError('relay_unavailable', 'The local CU Bridge relay did not respond.');
    }
    if (!response.ok) throw new CuError(body.code, body.message);
    return body.value;
  });
  await server.connect(new StdioServerTransport());
}

main().catch(error => {
  console.error(error instanceof CuError ? error.message : 'The CU worker MCP server failed to start.');
  process.exitCode = 1;
});
