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
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export const AttachmentStore: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export const sanitizeFilename: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export const loadBridgeConfig: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export const saveBridgeConfig: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export const resolvePublicBaseUrl: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export const normalizePublicBaseUrl: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export const persistPublicBaseUrlFromEnv: any;
}

declare class Buffer extends Uint8Array {
  static from(
    data: string | ArrayBuffer | ArrayLike<number> | Uint8Array,
    encodingOrOffset?: string | number,
    length?: number
  ): Buffer;
  static alloc(size: number): Buffer;
  static concat(chunks: Uint8Array[], totalLength?: number): Buffer;
  static byteLength(value: string | Uint8Array, encoding?: string): number;
  static isBuffer(value: unknown): boolean;
  toString(encoding?: string, start?: number, end?: number): string;
  equals(other: Uint8Array): boolean;
  readUInt32BE(offset?: number): number;
  writeUInt32BE(value: number, offset?: number): number;
  indexOf(value: string | Uint8Array | number, byteOffset?: number): number;
  static compare(a: Uint8Array, b: Uint8Array): number;
  subarray(start?: number, end?: number): Buffer;
  slice(start?: number, end?: number): Buffer;
}

declare module 'node:crypto' {
  export interface Hash {
    update(data: string | Uint8Array): Hash;
    digest(encoding: 'hex'): string;
  }
  export function createHash(algorithm: string): Hash;
}

declare module 'node:fs' {
  export function chmodSync(path: string, mode: number): void;
  export function existsSync(path: string): boolean;
  export function mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): void;
  export function mkdtempSync(prefix: string): string;
  export function readFileSync(path: string, encoding: 'utf8'): string;
  export function readFileSync(path: string): Buffer;
  export function readdirSync(path: string): string[];
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  export function symlinkSync(target: string, path: string): void;
  export function unlinkSync(path: string): void;
  export function writeFileSync(path: string, data: string | Uint8Array, options?: unknown): void;
  export function copyFileSync(source: string, destination: string): void;
  export function statSync(path: string): { size: number; mode: number; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean };
  export function lstatSync(path: string): { size: number; mode: number; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean };
  export function realpathSync(path: string): string;
}

declare module 'node:os' {
  export function tmpdir(): string;
  export function homedir(): string;
}

declare module 'node:path' {
  export function join(...parts: string[]): string;
  export function resolve(...parts: string[]): string;
  export function dirname(path: string): string;
  export function basename(path: string): string;
  export function extname(path: string): string;
}


declare module 'node:net' {
  export interface AddressInfo {
    port: number;
    address: string;
  }
  export interface SocketServer {
    listen(port: number, host?: string, callback?: () => void): SocketServer;
    close(callback?: () => void): SocketServer;
    address(): AddressInfo | null;
  }
  export function createServer(): SocketServer;
}

declare module 'node:child_process' {
  export interface SpawnedProcess {
    pid?: number;
    exitCode?: number | null;
    kill(signal?: string): boolean;
    unref(): void;
    once(event: string, listener: (...args: unknown[]) => void): SpawnedProcess;
    on(event: string, listener: (...args: unknown[]) => void): SpawnedProcess;
  }
  export function execFileSync(command: string, args: string[], options: { encoding: 'utf8' }): string;
  export function spawn(command: string, args?: string[], options?: unknown): SpawnedProcess;
}

declare const process: {
  env: Record<string, string | undefined>;
  cwd(): string;
  execPath: string;
  argv: string[];
  pid: number;
  exit(code?: number): never;
  on(event: string, listener: (...args: unknown[]) => void): void;
};
