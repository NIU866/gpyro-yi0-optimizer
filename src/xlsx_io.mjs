/**
 * xlsx_io.mjs
 *
 * Zero-dependency pure Node.js (.xlsx OOXML) reader and writer using built-in node:zlib.
 * Allows users to configure Gpyro GA optimization directly in Excel (.xlsx) spreadsheets
 * (matching official Gpyro's ga / ga_phi sheets) and export GA results back to .xlsx.
 */
import fs from 'node:fs';
import zlib from 'node:zlib';

// ---------------- CRC-32 for ZIP writing ----------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

// ---------------- Minimal ZIP Reader ----------------
function unzipEntries(buf) {
  // Find End of Central Directory (EOCD) signature 0x06054b50
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error('Invalid .xlsx file: ZIP EOCD signature not found');

  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const map = new Map();
  let ptr = cdOffset;

  for (let n = 0; n < totalEntries; n++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error('Invalid .xlsx file: corrupt ZIP central directory');
    }
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOff = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    const lNameLen = buf.readUInt16LE(localHeaderOff + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOff + 28);
    const dataStart = localHeaderOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);

    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);

    map.set(name, data);
  }
  return map;
}

// ---------------- Minimal ZIP Writer ----------------
function zipEntries(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, compBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compBuf.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    centrals.push(cd, nameBuf);

    offset += local.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, cdBuf, eocd]);
}

// ---------------- XML Helpers ----------------
function unescapeXml(str) {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colLettersToIdx(letters) {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function colIdxToLetters(idx) {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function parseSharedStrings(xml) {
  const list = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRe.exec(xml)) !== null) {
    const parts = [];
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tm;
    while ((tm = tRe.exec(m[1])) !== null) parts.push(unescapeXml(tm[1]));
    list.push(parts.join(''));
  }
  return list;
}

function parseWorksheetXml(xml, sharedStrings) {
  const rows = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRe.exec(xml)) !== null) {
    const rTag = rm[0].match(/<row\b[^>]*r="(\d+)"/);
    const rowIdx = rTag ? Number(rTag[1]) - 1 : rows.length;
    while (rows.length <= rowIdx) rows.push([]);

    const rowArr = rows[rowIdx];
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    let fallbackCol = 0;
    while ((cm = cellRe.exec(rm[1])) !== null) {
      const attrs = cm[1];
      const inner = cm[2] || '';
      const refM = attrs.match(/\br="([A-Z]+)\d+"/);
      const colIdx = refM ? colLettersToIdx(refM[1]) : fallbackCol;
      fallbackCol = colIdx + 1;
      while (rowArr.length <= colIdx) rowArr.push('');

      const tM = attrs.match(/\bt="([^"]+)"/);
      const cellType = tM ? tM[1] : 'n';

      if (cellType === 'inlineStr') {
        const parts = [];
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let tm;
        while ((tm = tRe.exec(inner)) !== null) parts.push(unescapeXml(tm[1]));
        rowArr[colIdx] = parts.join('');
      } else {
        const vM = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        if (!vM) {
          rowArr[colIdx] = '';
        } else {
          const rawVal = unescapeXml(vM[1].trim());
          if (cellType === 's') {
            rowArr[colIdx] = sharedStrings[Number(rawVal)] ?? '';
          } else if (cellType === 'b') {
            rowArr[colIdx] = rawVal === '1' || rawVal.toLowerCase() === 'true';
          } else if (cellType === 'str' || cellType === 'e') {
            rowArr[colIdx] = rawVal;
          } else {
            const num = Number(rawVal);
            rowArr[colIdx] = rawVal !== '' && Number.isFinite(num) ? num : rawVal;
          }
        }
      }
    }
  }
  return rows;
}

/**
 * Read an .xlsx file into a map of { sheetName: Array<Array<string|number|boolean>> }.
 */
export function readXlsx(filePath) {
  const buf = fs.readFileSync(filePath);
  const entries = unzipEntries(buf);

  const wbXml = entries.get('xl/workbook.xml')?.toString('utf8');
  const relsXml = entries.get('xl/_rels/workbook.xml.rels')?.toString('utf8');
  if (!wbXml || !relsXml) {
    throw new Error(`Missing xl/workbook.xml or relationships in ${filePath}`);
  }

  const relMap = new Map();
  const relRe = /<Relationship\b[^>]*>/g;
  let rm;
  while ((rm = relRe.exec(relsXml)) !== null) {
    const idM = rm[0].match(/\bId="([^"]+)"/);
    const tgtM = rm[0].match(/\bTarget="([^"]+)"/);
    if (idM && tgtM) {
      let target = tgtM[1].replace(/^\/+/, '');
      if (!target.startsWith('xl/')) target = `xl/${target}`;
      relMap.set(idM[1], target);
    }
  }

  const ssXml = entries.get('xl/sharedStrings.xml')?.toString('utf8');
  const sharedStrings = ssXml ? parseSharedStrings(ssXml) : [];

  const sheets = {};
  const sheetRe = /<sheet\b[^>]*>/g;
  let sm;
  while ((sm = sheetRe.exec(wbXml)) !== null) {
    const nameM = sm[0].match(/\bname="([^"]+)"/);
    const ridM = sm[0].match(/\br:id="([^"]+)"/);
    if (!nameM || !ridM) continue;
    const name = unescapeXml(nameM[1]);
    const target = relMap.get(ridM[1]);
    const wsBuf = target ? entries.get(target) : null;
    if (!wsBuf) continue;
    sheets[name] = parseWorksheetXml(wsBuf.toString('utf8'), sharedStrings);
  }
  return sheets;
}

/**
 * Write a clean, standards-compliant .xlsx workbook with styled headers & custom column widths.
 *
 * sheetSpecs: Array<{
 *   name: string,
 *   rows: Array<Array<string|number|boolean|null|undefined>>,
 *   colWidths?: number[],
 *   headerRows?: number[]  // 0-based row indices styled as bold shaded headers
 * }>
 */
export function writeXlsx(filePath, sheetSpecs) {
  const entries = [];

  const contentTypes = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    ...sheetSpecs.map((_, i) => (
      `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
    )),
    '</Types>',
  ].join('');
  entries.push({ name: '[Content_Types].xml', data: contentTypes });

  const rootRels = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>',
    '</Relationships>',
  ].join('');
  entries.push({ name: '_rels/.rels', data: rootRels });

  const wbXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
    '<sheets>',
    ...sheetSpecs.map((s, i) => `<sheet name="${escapeXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`),
    '</sheets>',
    '</workbook>',
  ].join('');
  entries.push({ name: 'xl/workbook.xml', data: wbXml });

  const wbRels = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    ...sheetSpecs.map((_, i) => (
      `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
    )),
    `<Relationship Id="rId${sheetSpecs.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
    '</Relationships>',
  ].join('');
  entries.push({ name: 'xl/_rels/workbook.xml.rels', data: wbRels });

  // Styles: 0=default, 1=bold header fill, 2=accent highlight row (new ic/bc extensions), 3=bold section title
  const stylesXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    '<fonts count="3">',
    '<font><sz val="11"/><name val="Calibri"/></font>',
    '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>',
    '<font><b/><sz val="11"/><color rgb="FF1F4E78"/><name val="Calibri"/></font>',
    '</fonts>',
    '<fills count="4">',
    '<fill><patternFill patternType="none"/></fill>',
    '<fill><patternFill patternType="gray125"/></fill>',
    '<fill><patternFill patternType="solid"><fgColor rgb="FF1F4E78"/><bgColor indexed="64"/></patternFill></fill>',
    '<fill><patternFill patternType="solid"><fgColor rgb="FFE8F4FD"/><bgColor indexed="64"/></patternFill></fill>',
    '</fills>',
    '<borders count="2">',
    '<border><left/><right/><top/><bottom/><diagonal/></border>',
    '<border><left style="thin"><color rgb="FFD0D7DE"/></left><right style="thin"><color rgb="FFD0D7DE"/></right><top style="thin"><color rgb="FFD0D7DE"/></top><bottom style="thin"><color rgb="FFD0D7DE"/></bottom><diagonal/></border>',
    '</borders>',
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>',
    '<cellXfs count="4">',
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0"/>',
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>',
    '<xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>',
    '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>',
    '</cellXfs>',
    '</styleSheet>',
  ].join('');
  entries.push({ name: 'xl/styles.xml', data: stylesXml });

  sheetSpecs.forEach((spec, idx) => {
    const headerSet = new Set(spec.headerRows || []);
    const highlightSet = new Set(spec.highlightRows || []);
    const titleSet = new Set(spec.titleRows || []);

    const colsXml = spec.colWidths && spec.colWidths.length
      ? '<cols>' + spec.colWidths.map((w, ci) => `<col min="${ci + 1}" max="${ci + 1}" width="${w}" customWidth="1"/>`).join('') + '</cols>'
      : '';

    const rowsXml = (spec.rows || []).map((row, ri) => {
      const styleId = headerSet.has(ri) ? 1 : (highlightSet.has(ri) ? 2 : (titleSet.has(ri) ? 3 : 0));
      const cells = row.map((val, ci) => {
        if (val === null || val === undefined || val === '') return '';
        const ref = `${colIdxToLetters(ci)}${ri + 1}`;
        const sAttr = styleId > 0 ? ` s="${styleId}"` : '';
        if (typeof val === 'number' && Number.isFinite(val)) {
          return `<c r="${ref}"${sAttr}><v>${val}</v></c>`;
        }
        if (typeof val === 'boolean') {
          return `<c r="${ref}" t="b"${sAttr}><v>${val ? 1 : 0}</v></c>`;
        }
        return `<c r="${ref}" t="inlineStr"${sAttr}><is><t xml:space="preserve">${escapeXml(val)}</t></is></c>`;
      }).filter(Boolean).join('');
      return `<row r="${ri + 1}">${cells}</row>`;
    }).join('');

    const wsXml = [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
      colsXml,
      '<sheetData>',
      rowsXml,
      '</sheetData>',
      '</worksheet>',
    ].join('');
    entries.push({ name: `xl/worksheets/sheet${idx + 1}.xml`, data: wsXml });
  });

  const zipBuf = zipEntries(entries);
  fs.writeFileSync(filePath, zipBuf);
}
