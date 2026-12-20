import { describe, expect, it } from 'vitest';
import {
  ATTACHMENT_LIMITS,
  classifyAttachment,
  extensionForMime,
  isAllowedExtension,
  isAllowedMime,
  isExecutableExtension,
  isExecutableMime,
  sanitizeFilename,
  utf8ToBase64
} from '../../src/shared/attachments';

describe('shared attachment policy & sanitization', () => {
  it('strips path separators, traversal, control characters and unsafe chars', () => {
    const samples = [
      '../../etc/passwd',
      '..\\..\\Windows\\System32\\cmd.exe',
      '/tmp/secret\u0000\nname.txt',
      'C:\\Users\\me\\report?.pdf',
      '....//....//x.md'
    ];
    for (const sample of samples) {
      const safe = sanitizeFilename(sample);
      expect(safe.length).toBeGreaterThan(0);
      expect(safe).not.toContain('/');
      expect(safe).not.toContain('\\');
      expect(safe).not.toContain('..');
      expect(safe).not.toMatch(/[\u0000-\u001f\u007f]/);
      expect(safe).not.toMatch(/[<>:"|?*]/);
    }
    expect(sanitizeFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFilename('', 'fallback.txt')).toBe('fallback.txt');
    expect(sanitizeFilename('..', 'fallback.txt')).toBe('fallback.txt');
    expect(sanitizeFilename('a'.repeat(300) + '.txt').length).toBeLessThanOrEqual(120);
  });

  it('rejects executable extensions, MIME types and non-whitelisted types', () => {
    for (const name of ['setup.exe', 'install.msi', 'disk.dmg', 'app.pkg', 'run.sh', 'go.bat', 'x.cmd', 'a.app', 'b.com', 'c.scr']) {
      expect(isExecutableExtension(name)).toBe(true);
      expect(classifyAttachment(name, '').allowed).toBe(false);
      expect(classifyAttachment(name, 'text/plain').reason).toBe('executable_not_allowed');
    }
    expect(isExecutableMime('application/x-msdownload')).toBe(true);
    expect(isExecutableMime('application/x-sh')).toBe(true);
    expect(classifyAttachment('innocent.txt', 'application/x-msdownload').reason).toBe(
      'executable_not_allowed'
    );
    expect(classifyAttachment('archive.rar', '')).toEqual(
      expect.objectContaining({ allowed: false, reason: 'type_not_allowed' })
    );
    expect(classifyAttachment('file.xyz', 'application/octet-stream').allowed).toBe(false);
    expect(isAllowedExtension('exe')).toBe(false);
    expect(isAllowedMime('application/x-msdownload')).toBe(false);
  });

  it('allows whitelisted images, documents, Office, zip and text/code', () => {
    const allowed: Array<[string, string]> = [
      ['photo.png', 'image/png'],
      ['scan.pdf', 'application/pdf'],
      ['report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['sheet.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
      ['deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
      ['old.doc', 'application/msword'],
      ['bundle.zip', 'application/zip'],
      ['notes.md', 'text/markdown'],
      ['main.ts', 'text/plain'],
      ['data.json', 'application/json']
    ];
    for (const [name, mime] of allowed) {
      expect(classifyAttachment(name, mime)).toEqual(
        expect.objectContaining({ allowed: true, filename: name })
      );
      expect(isAllowedExtension(name)).toBe(true);
      expect(isAllowedMime(mime)).toBe(true);
    }
    expect(extensionForMime('image/png')).toBe('png');
    expect(extensionForMime('video/mp4')).toBe('mp4');
    expect(extensionForMime('video/webm')).toBe('webm');
    expect(extensionForMime('video/quicktime')).toBe('mov');
    expect(extensionForMime('text/markdown')).toBe('md');
    expect(UTF8('hello')).toBe(utf8ToBase64('hello'));
    expect(ATTACHMENT_LIMITS.MAX_FILE_BYTES).toBe(20 * 1024 * 1024);
    expect(ATTACHMENT_LIMITS.MAX_VIDEO_BYTES).toBe(60 * 1024 * 1024);
    expect(ATTACHMENT_LIMITS.MAX_TOTAL_BYTES).toBe(100 * 1024 * 1024);
  });

  it('allows whitelisted video types with kind=video and rejects unwhitelisted video formats', () => {
    const allowed: Array<[string, string]> = [
      ['veo.mp4', 'video/mp4'],
      ['clip.webm', 'video/webm'],
      ['movie.mov', 'video/quicktime']
    ];
    for (const [name, mime] of allowed) {
      expect(classifyAttachment(name, mime)).toEqual(
        expect.objectContaining({ allowed: true, filename: name, mimeType: mime, kind: 'video' })
      );
      expect(isAllowedExtension(name)).toBe(true);
      expect(isAllowedMime(mime)).toBe(true);
    }
    expect(classifyAttachment('clip.avi', 'video/x-msvideo').allowed).toBe(false);
    expect(classifyAttachment('clip.ogv', 'video/ogg').allowed).toBe(false);
    expect(isAllowedMime('video/x-flv')).toBe(false);
  });
});

function UTF8(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}
