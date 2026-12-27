import { kibleteynTools } from './kibleteyn';
import { orbitTools } from './orbit';
import { calendarTools } from './takvim';
import type { ToolDef } from './types';

// Every tool the MCP server offers, in tools/list order. A new group appends its ToolDef[] here.
export const tools: readonly ToolDef[] = [...orbitTools, ...kibleteynTools, ...calendarTools];
export const toolByName = new Map(tools.map(tool => [tool.name, tool]));
