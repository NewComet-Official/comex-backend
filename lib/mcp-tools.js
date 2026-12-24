// Application-level tool definitions. The caller supplies the existing services.
const text = { type: 'string', minLength: 1 };
const definitions = [
  { name: 'list_agents', description: 'List available AI agents.', properties: {}, required: [] },
  { name: 'run_agent', description: 'Ask an AI agent a question.', properties: { agentId: text, message: text }, required: ['agentId', 'message'] },
  { name: 'list_knowledge_bases', description: 'List available knowledge bases.', properties: {}, required: [] },
  { name: 'search_knowledge', description: 'Search a knowledge base.', properties: { knowledgeBaseId: text, query: text }, required: ['knowledgeBaseId', 'query'] },
  { name: 'get_document', description: 'Retrieve a knowledge document.', properties: { knowledgeBaseId: text, documentId: text }, required: ['knowledgeBaseId', 'documentId'] },
];

export function listMcpTools() {
  return definitions.map(({ name, description, properties, required }) => ({
    name, description,
    inputSchema: { type: 'object', properties: structuredClone(properties), required: [...required], additionalProperties: false },
  }));
}

export function createMcpToolRunner(services) {
  return async function runTool(name, args = {}) {
    const definition = definitions.find(tool => tool.name === name);
    if (!definition) throw new Error('Unknown tool');
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid arguments');
    for (const key of Object.keys(args)) {
      if (!Object.hasOwn(definition.properties, key)) throw new Error(`Unexpected argument: ${key}`);
    }
    for (const key of definition.required) {
      if (typeof args[key] !== 'string' || !args[key].trim()) throw new Error(`Missing argument: ${key}`);
    }
    if (typeof services[name] !== 'function') throw new Error('Tool service unavailable');
    const result = await services[name]({ ...args });
    return { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result ?? null) }] };
  };
}
