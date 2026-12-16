import { orbitTools } from './orbit';
import type { ToolDef } from './types';

// Every tool the MCP server offers. New groups (FAZ 2: Kıbleteyn) are appended here.
export const tools: readonly ToolDef[] = [...orbitTools];
export const toolByName = new Map(tools.map(tool => [tool.name, tool]));
