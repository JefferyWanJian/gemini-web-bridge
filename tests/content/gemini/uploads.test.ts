// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalBridgeClient } from '../../../src/background/local-bridge';
import { GeminiAdapter, GeminiAdapterError } from '../../../src/content/gemini/adapter';
import { readInputText } from '../../../src/content/gemini/human-sim';
import {
  findComposerFileInputForFile,
  findUniqueComposerFileInput,
  injectFilesIntoComposer,
  verifyAndBuildFiles
} from '../../../src/content/gemini/uploads';
import type { UploadTransferPayload } from '../../../src/shared/attachments';
import geminiHtml from '../../fixtures/gemini-dom.html?raw';

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeUploadPayload(name: string, mimeType: string, bytes: Buffer): UploadTransferPayload {
  return {
    uploadId: 'upl_0123456789abcdef01234567',
    filename: name,
    mimeType,
    size: bytes.length,
    sha256: sha256Hex(bytes),
    base64: bytes.toString('base64')
  };
}

class FakeDataTransfer {
  private readonly list: File[] = [];
  readonly items = {
    add: (file: File) => {
      this.list.push(file);
    }
  };
  get files(): FileList {
    const arr = this.list;
    return Object.assign(arr, {
      item: (i: number) => arr[i] ?? null
    }) as unknown as FileList;
  }
}

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
]);

function installFakeDataTransfer() {
  const prevGlobal = (globalThis as any).DataTransfer;
  const prevWin = (window as any).DataTransfer;
  (globalThis as any).DataTransfer = FakeDataTransfer;
  (window as any).DataTransfer = FakeDataTransfer;
  return () => {
    (globalThis as any).DataTransfer = prevGlobal;
    (window as any).DataTransfer = prevWin;
  };
}

function setupComposerDom(opts: { withFileInput?: boolean; extraFileInput?: boolean; humanChip?: boolean } = {}) {
  const doc = new DOMParser().parseFromString(geminiHtml, 'text/html');
  const composer = doc.querySelector('input-area-v2')!;
  const inputEl = doc.querySelector<HTMLElement>('.ql-editor')!;
  const sendBtn = doc.querySelector<HTMLButtonElement>('button.send-button')!;
  sendBtn.disabled = true;

  // Wire simple editor -> send button enabling for jsdom
  doc.execCommand = ((cmd: string, _ui: boolean, value?: string) => {
    if (cmd === 'insertText') {
      inputEl.textContent = value ?? '';
      sendBtn.disabled = inputEl.textContent.trim().length === 0;
      return true;
    }
    if (cmd === 'delete') {
      inputEl.textContent = '';
      sendBtn.disabled = true;
      return true;
    }
    return false;
  }) as typeof doc.execCommand;
  inputEl.addEventListener('input', () => {
    sendBtn.disabled = readInputText(inputEl).length === 0;
  });

  if (opts.humanChip) {
    const humanChip = doc.createElement('uploader-file-preview');
    humanChip.setAttribute('data-owner', 'human');
    const removeBtn = doc.createElement('button');
    removeBtn.setAttribute('aria-label', 'Remove file');
    removeBtn.addEventListener('click', () => humanChip.remove());
    humanChip.appendChild(removeBtn);
    composer.appendChild(humanChip);
  }

  let fileInput: HTMLInputElement | null = null;
  if (opts.withFileInput !== false) {
    fileInput = doc.createElement('input');
    fileInput.type = 'file';
    fileInput.style.display = 'none';
    // jsdom strictly rejects non-native FileList objects on HTMLInputElement.prototype.files
    let storedFiles: FileList | null = null;
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      get: () => storedFiles,
      set: (val: FileList | null) => {
        storedFiles = val;
      }
    });
    composer.appendChild(fileInput);
  }
  if (opts.extraFileInput) {
    const extra = doc.createElement('input');
    extra.type = 'file';
    composer.appendChild(extra);
  }

  return { doc, composer, inputEl, sendBtn, fileInput };
}

function createBridgeChip(doc: Document, filename: string, pending: boolean): HTMLElement {
  const chip = doc.createElement('uploader-file-preview');
  chip.setAttribute('data-bridge-test', filename);
  if (pending) {
    const spinner = doc.createElement('mat-progress-spinner');
    spinner.setAttribute('role', 'progressbar');
    chip.appendChild(spinner);
  }
  const removeBtn = doc.createElement('button');
  removeBtn.setAttribute('aria-label', 'Remove file');
  removeBtn.addEventListener('click', () => chip.remove());
  chip.appendChild(removeBtn);
  return chip;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('P2 Attachment Upload — LocalBridgeClient protocol', () => {
  it('declares supportsFileUpload: true in HELLO and forwards files on ASK_GEMINI', async () => {
    const sent: any[] = [];
    const handlers: Array<(...args: any[]) => void> = [];
    let openHandler!: () => void;
    let msgHandler!: (e: { data: string }) => void;
    const prevWs = (globalThis as any).WebSocket;
    const prevChrome = (globalThis as any).chrome;

    class MockWs {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = 1;
      constructor() {
        queueMicrotask(() => openHandler?.());
      }
      addEventListener(type: string, fn: any) {
        if (type === 'open') openHandler = fn;
        if (type === 'message') msgHandler = fn;
        handlers.push(fn);
      }
      send(raw: string) {
        sent.push(JSON.parse(raw));
      }
      close() {
        this.readyState = 3;
      }
    }

    (globalThis as any).WebSocket = MockWs;
    (globalThis as any).chrome = {
      storage: { local: { get: async () => ({}), set: async () => undefined } },
      alarms: { create: async () => undefined, clear: async () => undefined },
      runtime: { getManifest: () => ({ version: '1.2.3' }) }
    };

    try {
      const receivedAsk: any[] = [];
      const client = new LocalBridgeClient({
        onAskGemini: async (req) => {
          receivedAsk.push(req);
          return { taskId: 't_1' };
        },
        onCancelTask: async () => undefined,
        getQueueState: () => ({ version: 1, generationEpoch: 1, activeTask: null, queue: [], lastCompletedTask: null })
      });
      await client.updateConfig({ enabled: true, wsUrl: 'ws://127.0.0.1:18765/ws', token: 'tok' });
      await new Promise((r) => setTimeout(r, 10));

      const hello = sent.find((m) => m.type === 'HELLO');
      expect(hello.supportsFileUpload).toBe(true);

      const filePayload = makeUploadPayload('ref.png', 'image/png', PNG_BYTES);
      msgHandler({
        data: JSON.stringify({
          type: 'ASK_GEMINI',
          requestId: 'req_1',
          prompt: 'describe',
          targetId: null,
          newChat: true,
          files: [filePayload]
        })
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(receivedAsk[0].files).toEqual([filePayload]);
    } finally {
      (globalThis as any).WebSocket = prevWs;
      (globalThis as any).chrome = prevChrome;
    }
  });
});

describe('P2 Attachment Upload — content script verification, injection & cleanup', () => {
  it('verifies SHA-256 and limits in verifyAndBuildFiles', async () => {
    const valid = makeUploadPayload('ref.png', 'image/png', PNG_BYTES);
    const built = await verifyAndBuildFiles([valid]);
    expect(built).toHaveLength(1);
    expect(built[0]!.name).toBe('ref.png');
    expect(built[0]!.type).toBe('image/png');

    await expect(
      verifyAndBuildFiles([{ ...valid, sha256: 'a'.repeat(64) }])
    ).rejects.toMatchObject({ code: 'INVALID_UPLOAD_FILE' });

    await expect(
      verifyAndBuildFiles([{ ...valid, size: 999 }])
    ).rejects.toMatchObject({ code: 'INVALID_UPLOAD_FILE' });

    await expect(
      verifyAndBuildFiles([valid, valid, valid, valid, valid])
    ).rejects.toMatchObject({ code: 'UPLOAD_LIMIT_EXCEEDED' });
  });

  it('requires a unique input[type="file"] inside the composer', () => {
    const missing = setupComposerDom({ withFileInput: false });
    expect(() => findUniqueComposerFileInput(missing.composer, 1)).toThrow(
      expect.objectContaining({ code: 'UPLOAD_FAILED' })
    );

    const dup = setupComposerDom({ withFileInput: true, extraFileInput: true });
    expect(() => findUniqueComposerFileInput(dup.composer, 1)).toThrow(
      expect.objectContaining({ code: 'UPLOAD_FAILED' })
    );

    const ok = setupComposerDom({ withFileInput: true });
    expect(findUniqueComposerFileInput(ok.composer, 1)).toBe(ok.fileInput);
  });

  it('selects the unique matching input in Gemini 3-input uploader DOM (image/video vs direct doc vs menu doc)', () => {
    const restoreDt = installFakeDataTransfer();
    try {
      const { doc, composer } = setupComposerDom({ withFileInput: false });
      const attachInputProps = (inp: HTMLInputElement) => {
        let stored: FileList | null = null;
        Object.defineProperty(inp, 'files', {
          configurable: true,
          get: () => stored,
          set: (v: FileList | null) => { stored = v; }
        });
      };

      const menuList = doc.createElement('mat-action-list');
      const menuUploader = doc.createElement('images-files-uploader');
      const menuDocInput = doc.createElement('input');
      menuDocInput.type = 'file';
      menuDocInput.setAttribute('accept', '.txt,.pdf,.md');
      attachInputProps(menuDocInput);
      menuUploader.appendChild(menuDocInput);
      menuList.appendChild(menuUploader);

      const hiddenUploader = doc.createElement('uploader');
      const mediaInput = doc.createElement('input');
      mediaInput.type = 'file';
      mediaInput.setAttribute('accept', 'image/*,video/*');
      attachInputProps(mediaInput);

      const directDocInput = doc.createElement('input');
      directDocInput.type = 'file';
      directDocInput.setAttribute('accept', '.txt,.pdf,.md');
      attachInputProps(directDocInput);

      hiddenUploader.append(menuList, mediaInput, directDocInput);
      composer.appendChild(hiddenUploader);

      const imgFile = new File([PNG_BYTES], 'ref.png', { type: 'image/png' });
      const pdfFile = new File([Buffer.from('%PDF-1.4')], 'doc.pdf', { type: 'application/pdf' });
      expect(findComposerFileInputForFile(composer, imgFile, 1)).toBe(mediaInput);
      expect(findComposerFileInputForFile(composer, pdfFile, 1)).toBe(directDocInput);

      let mediaChanges = 0;
      let docChanges = 0;
      let menuChanges = 0;
      mediaInput.addEventListener('change', () => mediaChanges++);
      directDocInput.addEventListener('change', () => docChanges++);
      menuDocInput.addEventListener('change', () => menuChanges++);

      const session = injectFilesIntoComposer(doc, composer as HTMLElement, [imgFile, pdfFile]);
      expect(session.inputEls).toEqual([mediaInput, directDocInput]);
      expect(mediaChanges).toBe(1);
      expect(docChanges).toBe(1);
      expect(menuChanges).toBe(0);
    } finally {
      restoreDt();
    }
  });

  it('injects via DataTransfer, waits for chips + spinner completion + enabled send button, and submits', async () => {
    const restoreDt = installFakeDataTransfer();
    try {
      const { doc, composer, sendBtn, fileInput } = setupComposerDom({ withFileInput: true });
      let changeCount = 0;
      fileInput!.addEventListener('change', () => {
        changeCount++;
        const chip = createBridgeChip(doc, 'ref.png', true);
        composer.appendChild(chip);
        sendBtn.disabled = true;
        setTimeout(() => {
          chip.querySelector('mat-progress-spinner')?.remove();
          sendBtn.disabled = false;
        }, 40);
      });

      let submitted = false;
      sendBtn.addEventListener('click', () => {
        submitted = true;
        const scroller = doc.querySelector('infinite-scroller')!;
        const reply = doc.createElement('model-response');
        const content = doc.createElement('message-content');
        content.textContent = 'Received image';
        const actions = doc.createElement('message-actions');
        reply.append(content, actions);
        scroller.appendChild(reply);
      });

      const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/app');
      const result = await adapter.sendAndStream('Describe this', {
        newChat: false,
        files: [makeUploadPayload('ref.png', 'image/png', PNG_BYTES)],
        uploadReadyTimeoutMs: 2_000,
        uploadReadyPollMs: 15,
        humanDelayRange: [0, 0],
        completionStableMs: 20,
        throttleMs: 15,
        onDelta: () => undefined,
        signal: new AbortController().signal
      });
      expect(changeCount).toBe(1);
      expect(submitted).toBe(true);
      expect(result).toContain('Received image');
    } finally {
      restoreDt();
    }
  });

  it('cleans up ONLY bridge-attached chips and draft text on UPLOAD_TIMEOUT while leaving human chip untouched', async () => {
    const restoreDt = installFakeDataTransfer();
    try {
      const { doc, composer, inputEl, sendBtn, fileInput } = setupComposerDom({
        withFileInput: true,
        humanChip: true
      });
      fileInput!.addEventListener('change', () => {
        const chip = createBridgeChip(doc, 'stuck.png', true);
        composer.appendChild(chip);
        sendBtn.disabled = true; // spinner never finishes
      });

      const adapter = new GeminiAdapter(doc, () => 'https://gemini.google.com/app');
      let caught: GeminiAdapterError | null = null;
      try {
        await adapter.sendAndStream('Describe stuck image', {
          newChat: false,
          files: [makeUploadPayload('stuck.png', 'image/png', PNG_BYTES)],
          uploadReadyTimeoutMs: 80,
          uploadReadyPollMs: 15,
          humanDelayRange: [0, 0],
          onDelta: () => undefined,
          signal: new AbortController().signal
        });
      } catch (err) {
        caught = err as GeminiAdapterError;
      }

      expect(caught).toBeInstanceOf(GeminiAdapterError);
      expect(caught?.code).toBe('UPLOAD_TIMEOUT');
      expect(caught?.diagnostics).toMatchObject({ fileCount: 1, readyCount: 0, cleanupOk: true });
      // Bridge chip removed, human chip preserved, draft cleared (no 409 DRAFT_PRESENT!)
      expect(composer.querySelector('[data-bridge-test="stuck.png"]')).toBeNull();
      expect(composer.querySelector('[data-owner="human"]')).not.toBeNull();
      expect(readInputText(inputEl)).toBe('');
      expect(fileInput!.value).toBe('');
    } finally {
      restoreDt();
    }
  });

  it('cleans up bridge chip and draft text on AbortSignal and missing file input, and leaves text-only unaffected', async () => {
    const restoreDt = installFakeDataTransfer();
    try {
      // Abort during upload wait
      const ab = setupComposerDom({ withFileInput: true, humanChip: true });
      ab.fileInput!.addEventListener('change', () => {
        ab.composer.appendChild(createBridgeChip(ab.doc, 'abort.png', true));
        ab.sendBtn.disabled = true;
      });
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 30);
      const adapterAbort = new GeminiAdapter(ab.doc, () => 'https://gemini.google.com/app');
      await expect(
        adapterAbort.sendAndStream('Abort test', {
          newChat: false,
          files: [makeUploadPayload('abort.png', 'image/png', PNG_BYTES)],
          uploadReadyTimeoutMs: 2_000,
          uploadReadyPollMs: 15,
          humanDelayRange: [0, 0],
          onDelta: () => undefined,
          signal: ctrl.signal
        })
      ).rejects.toMatchObject({ code: 'CANCELLED', diagnostics: expect.objectContaining({ cleanupOk: true }) });
      expect(ab.composer.querySelector('[data-bridge-test="abort.png"]')).toBeNull();
      expect(ab.composer.querySelector('[data-owner="human"]')).not.toBeNull();
      expect(readInputText(ab.inputEl)).toBe('');

      // Missing input[type="file"] clears draft text so no 409 DRAFT_PRESENT lingers
      const miss = setupComposerDom({ withFileInput: false });
      const adapterMiss = new GeminiAdapter(miss.doc, () => 'https://gemini.google.com/app');
      await expect(
        adapterMiss.sendAndStream('Missing input test', {
          newChat: false,
          files: [makeUploadPayload('miss.png', 'image/png', PNG_BYTES)],
          humanDelayRange: [0, 0],
          onDelta: () => undefined,
          signal: new AbortController().signal
        })
      ).rejects.toMatchObject({ code: 'UPLOAD_FAILED', diagnostics: expect.objectContaining({ cleanupOk: true }) });
      expect(readInputText(miss.inputEl)).toBe('');

      // Text-only succeeds even without input[type="file"]
      miss.sendBtn.addEventListener('click', () => {
        const scroller = miss.doc.querySelector('infinite-scroller')!;
        const reply = miss.doc.createElement('model-response');
        const content = miss.doc.createElement('message-content');
        content.textContent = 'Text only ok';
        reply.append(content, miss.doc.createElement('message-actions'));
        scroller.appendChild(reply);
      });
      const textRes = await adapterMiss.sendAndStream('Plain text', {
        newChat: false,
        humanDelayRange: [0, 0],
        completionStableMs: 20,
        throttleMs: 15,
        onDelta: () => undefined,
        signal: new AbortController().signal
      });
      expect(textRes).toContain('Text only ok');
    } finally {
      restoreDt();
    }
  });
});
