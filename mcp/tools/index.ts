import { projectTools } from './projeler';
import { dataTools } from './veri';
import { kibleteynTools } from './kibleteyn';
import { receivableTools } from './odemeler';
import { orbitTools } from './orbit';
import { calendarTools } from './takvim';
import type { ToolDef } from './types';

// Every tool the MCP server offers, in tools/list order. A new group appends its ToolDef[] here.
export const tools: readonly ToolDef[] = [...orbitTools, ...kibleteynTools, ...calendarTools, ...receivableTools, ...projectTools, ...dataTools];
export const toolByName = new Map(tools.map(tool => [tool.name, tool]));
