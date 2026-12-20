export interface GeminiRoute {
  id: string | null;
  switchModel?: 'helium' | 'neon';
  accountIndex: number;
  preferPopup?: boolean;
}

export function pageId(url: string, account: number): string | null | undefined {
  const match = /^https:\/\/gemini\.google\.com\/(?:u\/(0|[1-9]\d{0,3})\/)?app(?:\/([a-f0-9]{16}))?\/?$/.exec(url);
  if (!match || Number(match[1] ?? 0) !== account) return undefined;
  return match[2] ?? null;
}
