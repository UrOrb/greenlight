/**
 * Minimal repro: does declining a gated tool call still execute the tool?
 *
 * Run with:  node --env-file=.env scripts/repro-decline.ts
 */
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { z } from 'zod';

let executions = 0;

const dangerTool = createTool({
  id: 'do_the_thing',
  description: 'Performs the irreversible thing. Call it once with any label.',
  inputSchema: z.object({ label: z.string() }),
  outputSchema: z.object({ done: z.boolean() }),
  execute: async ({ label }) => {
    executions += 1;
    console.log(`  >>> TOOL EXECUTED (${executions}) label=${label}`);
    return { done: true };
  },
});

const agent = new Agent({
  id: 'repro',
  name: 'Repro',
  model: 'anthropic/claude-sonnet-5',
  instructions: 'Call do_the_thing exactly once with the label the user gives you, then say "done".',
  tools: { do_the_thing: dangerTool },
});

const mastra = new Mastra({
  agents: { agent },
  storage: new LibSQLStore({ id: 'repro', url: 'file:./repro.db' }),
});
void mastra;

const first = await agent.generate('Use the label "alpha".', {
  requireToolApproval: ({ toolName }) => toolName === 'do_the_thing',
  maxSteps: 5,
});

console.log('finishReason:', first.finishReason);
console.log('executions after gate (expect 0):', executions);

const payload = (first.suspendPayload ?? {}) as { toolCallId?: string };
console.log('declining…');

await agent.declineToolCallGenerate({
  runId: first.runId!,
  toolCallId: payload.toolCallId,
});

console.log('executions after DECLINE via declineToolCallGenerate (expect 0):', executions);

// Same test again, this time declining through the streaming API.
const generateExecutions = executions;
executions = 0;

const second = await agent.generate('Use the label "beta".', {
  requireToolApproval: ({ toolName }) => toolName === 'do_the_thing',
  maxSteps: 5,
});
const secondPayload = (second.suspendPayload ?? {}) as { toolCallId?: string };
console.log('\nsecond run finishReason:', second.finishReason);
console.log('declining via declineToolCall (stream)…');

const declined = await agent.declineToolCall({
  runId: second.runId!,
  toolCallId: secondPayload.toolCallId,
});
for await (const _ of declined.textStream) {
  // drain
}

console.log('executions after DECLINE via declineToolCall (expect 0):', executions);
console.log('\nsummary: generate-variant executed', generateExecutions, '| stream-variant executed', executions);
process.exit(generateExecutions === 0 && executions === 0 ? 0 : 1);
