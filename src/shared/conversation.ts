export type GeminiModelMode = 'helium' | 'neon';
export type GeminiThinkingLevel = 'low' | 'medium' | 'high';
export type GeminiNewChatMode = 'chat' | 'task';

export interface GeminiRoute {
  id: string | null;
  switchModel?: GeminiModelMode;
  thinkingLevel?: GeminiThinkingLevel;
  thinkingLevelExplicit?: boolean;
  newChatMode?: GeminiNewChatMode;
  accountIndex: number;
  preferPopup?: boolean;
}

export function pageId(url: string, account: number): string | null | undefined {
  const match = /^https:\/\/gemini\.google\.com\/(?:u\/(0|[1-9]\d{0,3})\/)?app(?:\/([a-f0-9]{16}))?\/?$/.exec(url);
  if (!match || Number(match[1] ?? 0) !== account) return undefined;
  return match[2] ?? null;
}

export interface SanitizedUrlParts {
  actualOrigin: string | null;
  actualPath: string | null;
  hasQuery: boolean;
  hasHash: boolean;
}

export function sanitizeUrl(url: string | undefined | null): SanitizedUrlParts {
  if (typeof url !== 'string' || !url) {
    return { actualOrigin: null, actualPath: null, hasQuery: false, hasHash: false };
  }
  const hashIdx = url.indexOf('#');
  const beforeHash = hashIdx === -1 ? url : url.slice(0, hashIdx);
  try {
    const parsed = new URL(url);
    const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    return {
      actualOrigin: isHttp ? parsed.origin : parsed.protocol,
      actualPath: isHttp ? parsed.pathname || null : null,
      hasQuery: parsed.search.length > 0 || beforeHash.includes('?'),
      hasHash: parsed.hash.length > 0 || hashIdx !== -1
    };
  } catch {
    return {
      actualOrigin: null,
      actualPath: null,
      hasQuery: beforeHash.includes('?'),
      hasHash: hashIdx !== -1
    };
  }
}
