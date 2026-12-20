import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, open, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { InputError } from './config.mjs';
import { localTimestamp } from './markdown-mirror.mjs';

export const IMAGE_LIMIT = 10 * 1024 * 1024;
export const FILE_LIMIT = 50 * 1024 * 1024;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const UUID = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const IMAGE_EXTENSIONS = ['png', 'jpg', 'webp', 'gif'];
const DOCUMENTS = {
  pdf: { mime: 'application/pdf', kind: 'PDF' },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'Excel', zip: 'xl/' },
  xlsm: { mime: 'application/vnd.ms-excel.sheet.macroEnabled.12', kind: 'Excel', zip: 'xl/' },
  xls: { mime: 'application/vnd.ms-excel', kind: 'Excel', ole: true },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'Word', zip: 'word/' },
  doc: { mime: 'application/msword', kind: 'Word', ole: true },
};
const EXTENSIONS = [...IMAGE_EXTENSIONS, ...Object.keys(DOCUMENTS)];
const ASSET_PATH = new RegExp('^/api/attachments/(\\d{4}-(?:0[1-9]|1[0-2]))/(' + UUID + ')\\.(' + EXTENSIONS.join('|') + ')$');
export const UNSUPPORTED = '文件类型不支持。可上传 PNG、JPEG、WebP、GIF 图片，以及 Excel（xlsx、xlsm、xls）、Word（docx、doc）和 PDF。';

function tooLarge(message) {
  const error = new InputError(message);
  error.status = 413;
  return error;
}

export function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(PNG)) return { mime: 'image/png', extension: 'png' };
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', extension: 'jpg' };
  }
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return { mime: 'image/gif', extension: 'gif' };
  if (bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' &&
      ['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('ascii', 12, 16))) {
    return { mime: 'image/webp', extension: 'webp' };
  }
  return null;
}

// 文档按扩展名声明的类型核对文件头：PDF 以 %PDF- 开头；OOXML 是含 [Content_Types].xml 和对应目录的 ZIP；
// 旧版 xls/doc 是 OLE 复合文档。扩展名与内容不符时拒绝。
export function documentType(bytes, name) {
  const extension = extname(name ?? '').slice(1).toLowerCase();
  const spec = DOCUMENTS[extension];
  if (!spec) return null;
  if (extension === 'pdf') return bytes.toString('ascii', 0, 5) === '%PDF-' ? { ...spec, extension } : null;
  if (spec.ole) return bytes.subarray(0, 8).equals(OLE) ? { ...spec, extension } : null;
  if (!bytes.subarray(0, 4).equals(ZIP)) return null;
  return bytes.includes('[Content_Types].xml') && bytes.includes(spec.zip) ? { ...spec, extension } : null;
}

export function isImagePath(url) {
  return /\.(png|jpg|webp|gif)$/.test(url);
}

function fileName(raw, extension, fallback) {
  let name = '';
  if (typeof raw === 'string') {
    try { name = decodeURIComponent(raw); } catch { name = raw; }
  }
  name = basename(name.replaceAll('\\', '/')).replace(/[\u0000-\u001f\u007f/:]/g, '').trim().slice(0, 180);
  return name && name !== '.' && name !== '..' ? name : fallback + '.' + extension;
}

async function directory(path, create = false) {
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) throw new Error('附件目录必须是真实目录。');
}

export async function saveAttachment(config, store, bytes, rawName) {
  let decoded = '';
  try { decoded = decodeURIComponent(rawName ?? ''); } catch { decoded = rawName ?? ''; }
  const image = imageType(bytes);
  const document = image ? null : documentType(bytes, decoded);
  if (image && bytes.length > IMAGE_LIMIT) throw tooLarge('单张图片最大 10 MiB。');
  if (!image && !document) {
    const declared = extname(decoded).slice(1).toLowerCase();
    throw new InputError(DOCUMENTS[declared] ? '文件内容与扩展名 .' + declared + ' 不符，可能已损坏。' :
      IMAGE_EXTENSIONS.concat(['jpeg']).includes(declared) || !declared ? '图片文件头无效。支持 PNG、JPEG、WebP 和 GIF。' : UNSUPPORTED);
  }
  if (bytes.length > FILE_LIMIT) throw tooLarge('单个文件最大 50 MiB。');
  const type = image ?? document;
  const id = randomUUID();
  const month = localTimestamp().slice(0, 7);
  const filename = id + '.' + type.extension;
  const folder = join(config.attachmentRoot, month);
  await directory(config.attachmentRoot, true);
  await directory(folder, true);
  const metadata = {
    id, name: fileName(rawName, type.extension, image ? '截图' : '附件'), mime: type.mime, size: bytes.length,
    url: '/api/attachments/' + month + '/' + filename, local_path: join(folder, filename),
  };
  await writeFile(metadata.local_path, bytes, { mode: 0o600, flag: 'wx' });
  try {
    store.registerAttachment(metadata);
    return metadata;
  } catch (error) {
    await rm(metadata.local_path, { force: true });
    throw error;
  }
}

// v2.0 兼容别名，供既有外部脚本沿用。
export const saveImage = saveAttachment;

async function readRecord(config, record, headOnly) {
  const match = record?.url.match(ASSET_PATH);
  if (!match) return null;
  const [, month, id, extension] = match;
  const roots = [config.attachmentRoot, ...(config.legacyAttachmentRoots ?? [])];
  const matchedRoot = roots.find(root => record.local_path === join(root, month, id + '.' + extension));
  if (!matchedRoot) return null;
  const folder = join(matchedRoot, month);
  const expected = join(folder, id + '.' + extension);
  let file;
  try {
    await directory(matchedRoot);
    await directory(folder);
    file = await open(expected, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    const limit = IMAGE_EXTENSIONS.includes(extension) ? IMAGE_LIMIT : FILE_LIMIT;
    if (!info.isFile() || info.size !== record.size || info.size > limit) return null;
    return {
      mime: record.mime, size: info.size, name: record.name, path: expected,
      image: IMAGE_EXTENSIONS.includes(extension), data: headOnly ? undefined : await file.readFile(),
    };
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return null;
    throw error;
  } finally {
    await file?.close();
  }
}

export async function loadAttachment(config, store, path, headOnly = false) {
  const match = path.match(ASSET_PATH);
  if (!match) return null;
  const record = store.attachment(match[2]);
  if (!record || record.url !== path) return null;
  return readRecord(config, record, headOnly);
}

// v2.0 兼容别名，供既有外部脚本沿用。
export const loadImage = loadAttachment;

export function contentDisposition(name, inline) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return (inline ? 'inline' : 'attachment') + '; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(name);
}

// 原生 WKWebView 外壳没有下载代理，由本机服务把附件复制到「下载」文件夹，不覆盖同名文件。
export async function saveToDownloads(config, store, id, { reveal = true, downloads = join(homedir(), 'Downloads') } = {}) {
  if (typeof id !== 'string' || !new RegExp('^' + UUID + '$').test(id)) throw new InputError('附件编号无效。');
  const record = store.attachment(id);
  const file = record && await readRecord(config, record, true);
  if (!file) throw new InputError('附件不存在或已被移动。');
  await mkdir(downloads, { recursive: true });
  const extension = extname(file.name);
  const stem = file.name.slice(0, file.name.length - extension.length) || '附件';
  for (let index = 0; index < 200; index++) {
    const target = join(downloads, index ? stem + ' (' + index + ')' + extension : file.name);
    try {
      await copyFile(file.path, target, constants.COPYFILE_EXCL);
      if (reveal && process.platform === 'darwin') {
        const opener = spawn('open', ['-R', target], { stdio: 'ignore', detached: true });
        opener.on('error', () => {});
        opener.unref();
      }
      return { path: target, name: basename(target) };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new InputError('「下载」文件夹里同名文件过多，请先整理。');
}
