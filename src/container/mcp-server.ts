import { randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { baseTools, lookupTools, type AgentResponse } from '../shared/exchange.ts';

const [requests, responses] = process.argv.slice(2) as [string, string];

async function relay(request: { tool: string; arguments: unknown }): Promise<AgentResponse> {
  const name = `${randomUUID()}.json`;
  const path = join(requests, name);
  await writeFile(`${path}.tmp`, JSON.stringify(request));
  await rename(`${path}.tmp`, path);
  return awaitResponse(join(responses, name));
}

async function awaitResponse(path: string): Promise<AgentResponse> {
  for (;;) {
    try {
      return JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await sleep(200);
  }
}

const tools = { ...baseTools, ...(process.env.PROJECT_SEARCH === 'true' && lookupTools) };
const server = new McpServer({ name: 'backlog-agent-runner', version: '0.0.0' });
for (const [tool, definition] of Object.entries(tools)) {
  server.registerTool(tool, definition, async (args) => {
    const { accepted, message } = await relay({ tool, arguments: args });
    return { content: [{ type: 'text', text: message }], isError: !accepted };
  });
}
await server.connect(new StdioServerTransport());
