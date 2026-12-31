'use strict';

const zlib = require('node:zlib');
const path = require('node:path');

const MAX_SOP_FILE_BYTES = 2 * 1024 * 1024; // 2 MB

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

/**
 * Extracts a named entry from a ZIP buffer using Central Directory headers
 * (handles data-descriptor entries produced by Microsoft Word / LibreOffice).
 */
function extractZipEntry(zipBuf, targetName) {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw new Error('Invalid ZIP/DOCX file.');
  }

  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minOffset; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid DOCX archive (missing ZIP central directory).');
  }

  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const cdEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  let cursor = cdOffset;

  for (let idx = 0; idx < cdEntries && cursor + 46 <= zipBuf.length; idx++) {
    if (zipBuf.readUInt32LE(cursor) !== 0x02014b50) break;
    const compressionMethod = zipBuf.readUInt16LE(cursor + 10);
    const compressedSize = zipBuf.readUInt32LE(cursor + 20);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(cursor + 42);
    const fileName = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (fileName !== targetName) continue;
    if (localHeaderOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Corrupt local header for ${targetName}`);
    }
    const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const slice = zipBuf.subarray(dataStart, dataStart + compressedSize);
    if (compressionMethod === 0) return slice;
    if (compressionMethod === 8) return zlib.inflateRawSync(slice);
    throw new Error(`Unsupported ZIP compression method (${compressionMethod}) in DOCX.`);
  }

  return null;
}

function renderDocxParagraph(pXml) {
  const styleMatch = pXml.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/i);
  const styleVal = styleMatch ? styleMatch[1] : '';
  const isList = /<w:numPr\b/i.test(pXml) || /list/i.test(styleVal);

  let innerHtml = '';
  const runRegex = /<w:r\b[\s\S]*?<\/w:r>/g;
  const runs = pXml.match(runRegex) || [];

  for (const runXml of runs) {
    const rPr = (runXml.match(/<w:rPr\b[\s\S]*?<\/w:rPr>/) || [''])[0];
    const isBold = /<w:b(?:\s+w:val="(?:1|true)"|\s*\/)>/i.test(rPr);
    const isItalic = /<w:i(?:\s+w:val="(?:1|true)"|\s*\/)>/i.test(rPr);

    let runText = '';
    const tokenRegex = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:br\b[^>]*\/?>|<w:tab\b[^>]*\/?>/g;
    let tok;
    while ((tok = tokenRegex.exec(runXml)) !== null) {
      if (tok[1] !== undefined) {
        runText += escapeHtml(decodeXmlEntities(tok[1]));
      } else if (/^<w:br/i.test(tok[0])) {
        runText += '<br>';
      } else if (/^<w:tab/i.test(tok[0])) {
        runText += '&emsp;';
      }
    }
    if (!runText) continue;
    if (isBold) runText = `<strong>${runText}</strong>`;
    if (isItalic) runText = `<em>${runText}</em>`;
    innerHtml += runText;
  }

  if (!innerHtml.trim()) {
    return '<p class="sop-spacer"></p>';
  }
  if (/^title$/i.test(styleVal) || /^heading1$/i.test(styleVal)) return `<h1>${innerHtml}</h1>`;
  if (/^subtitle$/i.test(styleVal) || /^heading2$/i.test(styleVal)) return `<h2>${innerHtml}</h2>`;
  if (/^heading3$/i.test(styleVal)) return `<h3>${innerHtml}</h3>`;
  if (/^heading[4-6]$/i.test(styleVal)) return `<h4>${innerHtml}</h4>`;
  if (isList) return `<li class="sop-list-item">${innerHtml}</li>`;
  return `<p>${innerHtml}</p>`;
}

function renderDocxTable(tblXml) {
  const rows = tblXml.match(/<w:tr\b[\s\S]*?<\/w:tr>/g) || [];
  if (rows.length === 0) return '';
  const renderedRows = rows.map((trXml, rIdx) => {
    const cells = trXml.match(/<w:tc\b[\s\S]*?<\/w:tc>/g) || [];
    const tag = rIdx === 0 ? 'th' : 'td';
    const cellsHtml = cells.map((tcXml) => {
      const paras = tcXml.match(/<w:p\b[\s\S]*?<\/w:p>/g) || [];
      const content = paras.map((p) => renderDocxParagraph(p)).join('');
      return `<${tag}>${content}</${tag}>`;
    }).join('');
    return `<tr>${cellsHtml}</tr>`;
  }).join('');
  return `<div class="table-responsive" style="margin:0.75rem 0;"><table class="data-table sop-table">${renderedRows}</table></div>`;
}

function convertDocxXmlToSafeHtml(xmlString) {
  const bodyMatch = String(xmlString || '').match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/i);
  const bodyXml = bodyMatch ? bodyMatch[1] : String(xmlString || '');

  // Tokenize top-level tables and paragraphs without double-counting paragraphs inside tables
  const chunks = [];
  const blockRegex = /<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[\s\S]*?<\/w:p>/g;
  let match;
  let inList = false;

  while ((match = blockRegex.exec(bodyXml)) !== null) {
    const block = match[0];
    if (block.startsWith('<w:tbl')) {
      if (inList) { chunks.push('</ul>'); inList = false; }
      chunks.push(renderDocxTable(block));
    } else {
      const rendered = renderDocxParagraph(block);
      if (rendered.startsWith('<li')) {
        if (!inList) { chunks.push('<ul class="sop-list">'); inList = true; }
        chunks.push(rendered);
      } else {
        if (inList) { chunks.push('</ul>'); inList = false; }
        chunks.push(rendered);
      }
    }
  }
  if (inList) chunks.push('</ul>');

  const html = chunks.join('\n').trim();
  return html || '<p><em>(Empty document)</em></p>';
}

function convertDocxBufferToSafeHtml(buffer) {
  const xmlBuf = extractZipEntry(buffer, 'word/document.xml');
  if (!xmlBuf) {
    throw new Error('Invalid DOCX file: word/document.xml not found.');
  }
  return convertDocxXmlToSafeHtml(xmlBuf.toString('utf8'));
}

const ALLOWED_SOP_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'p', 'br', 'hr',
  'strong', 'b', 'em', 'i', 'u',
  'ul', 'ol', 'li', 'blockquote', 'code', 'pre',
  'div', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'span',
]);

function sanitizeSopHtml(rawHtml) {
  const input = String(rawHtml || '').trim();
  if (!input) return '';
  // Strip script/style/iframe blocks completely
  const stripped = input
    .replace(/<(script|style|iframe|object|embed|form|input|button|textarea|select)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|style|iframe|object|embed|form|input|button|textarea|select)\b[^>]*\/?>/gi, '');

  return stripped.replace(/<\/?([a-zA-Z0-9]+)(?:\s+[^>]*)?>/g, (full, tagName) => {
    const tag = tagName.toLowerCase();
    if (!ALLOWED_SOP_TAGS.has(tag)) return '';
    if (full.startsWith('</')) return `</${tag}>`;
    if (tag === 'br' || tag === 'hr') return `<${tag}>`;
    return `<${tag}>`;
  });
}

function validateAndProcessSopUpload({ fileName, fileBase64, maxBytes = MAX_SOP_FILE_BYTES } = {}) {
  const cleanName = path.basename(String(fileName || '').trim()).replace(/[\r\n\x00]/g, '');
  if (!cleanName) {
    throw new Error('File name is required.');
  }
  const ext = path.extname(cleanName).toLowerCase();
  if (ext !== '.pdf' && ext !== '.docx') {
    throw new Error('Only .pdf and .docx files are allowed for SOP.');
  }

  const rawB64 = String(fileBase64 || '').replace(/^data:[^;]+;base64,/i, '').trim();
  if (!rawB64) {
    throw new Error('File content is required.');
  }
  const buffer = Buffer.from(rawB64, 'base64');
  if (!buffer || buffer.length === 0) {
    throw new Error('Uploaded file is empty.');
  }
  if (buffer.length > maxBytes) {
    throw new Error(`File exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB.`);
  }

  if (ext === '.pdf') {
    if (buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new Error('Invalid PDF file (missing %PDF header).');
    }
    return {
      fileName: cleanName,
      fileExt: 'pdf',
      mimeType: 'application/pdf',
      fileSize: buffer.length,
      buffer,
      renderedHtml: '',
    };
  }

  // DOCX
  if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw new Error('Invalid DOCX file (missing PK ZIP header).');
  }
  const renderedHtml = convertDocxBufferToSafeHtml(buffer);
  return {
    fileName: cleanName,
    fileExt: 'docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    fileSize: buffer.length,
    buffer,
    renderedHtml,
  };
}

module.exports = {
  MAX_SOP_FILE_BYTES,
  extractZipEntry,
  convertDocxXmlToSafeHtml,
  convertDocxBufferToSafeHtml,
  sanitizeSopHtml,
  validateAndProcessSopUpload,
};
