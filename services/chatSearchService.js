import {
  FOOTBALL_ANALYST_SYSTEM_PROMPT,
  FOOTBALL_TOOL_DECLARATIONS,
  GET_FOOTBALL_MATCH_DATA_TOOL,
  runFootballChat,
  SEARCH_FOOTBALL_INTEL_TOOL,
} from './footballAnalystService.js';

export {
  FOOTBALL_ANALYST_SYSTEM_PROMPT,
  FOOTBALL_TOOL_DECLARATIONS,
  GET_FOOTBALL_MATCH_DATA_TOOL,
  runFootballChat,
  SEARCH_FOOTBALL_INTEL_TOOL,
};

export const SEARCH_SYSTEM_PROMPT = FOOTBALL_ANALYST_SYSTEM_PROMPT;
export const WEB_SEARCH_TOOL_DECLARATION = SEARCH_FOOTBALL_INTEL_TOOL;

export async function runChatWithSearch(userMessage, chatHistory = [], options = {}) {
  return runFootballChat(userMessage, chatHistory, options);
}
