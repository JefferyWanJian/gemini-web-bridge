declare module '*.html?raw' {
  const content: string;
  export default content;
}

declare module '*.mjs' {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mod: any;
  export default mod;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export const createBridgeDaemon: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export const createMcpHandler: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export const formatOpenAIMessagesToPrompt: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export const computeIncrementalDelta: any;
}
