'use strict';

// 공사 보고자료 양식(약식, templates/kto_report_short.hwpx)으로 hwpx 문서를 만든다.
// _llmwiki/src/hwpxgen.py 의 방식을 브라우저로 옮긴 것: 양식의 견본 문단(제목 상자·날짜줄·□·ㅇ·-·*·여백)을
// 찾아 두고, 명세 순서대로 복제해 본문을 새로 쌓는다. 양식의 예시 문단은 지운다.
// - 첫 문단(용지·쪽번호·머리말·제목 상자)은 지우지 않고 제목 칸 글자만 바꾼다.
// - 꼬리말 설정은 예시 문단에 붙어 있으므로 지우기 전에 날짜줄로 옮긴다. 복제본에서는 뗀다.
// - 줄 배치 정보(linesegarray)는 새 문단에서 지운다. 한글이 열 때 다시 계산한다.
// - 패키지는 항목 순서를 원본대로 쓴다(맨 앞 mimetype 무압축).
const HWPX = (() => {
  const HP = 'http://www.hancom.co.kr/hwpml/2011/paragraph';
  const TEMPLATE_URL = './templates/kto_report_short.hwpx';
  const JSZIP_URL = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
  const SECTION = 'Contents/section0.xml';
  const PREVIEW = 'Preview/PrvText.txt';
  const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes" ?>';
  const MARKERS = { h1: '□', h2: 'ㅇ', h3: '-', note: '*' };
  const STORED = /^(mimetype|version\.xml)$|\.(jpe?g|png)$/i; // 원본에서 무압축이던 항목

  const kids = (el, name) => [...el.children].filter((c) => c.namespaceURI === HP && c.localName === name);
  const desc = (el, name) => [...el.getElementsByTagNameNS(HP, name)];
  const textOf = (el) => desc(el, 't').map((t) => t.textContent).join('');
  const ownRaw = (p) => kids(p, 'run').flatMap((r) => kids(r, 't')).map((t) => t.textContent).join('');
  const ownText = (p) => ownRaw(p).trim();
  const leadSpaces = (p) => { const raw = ownRaw(p); return raw.length - raw.replace(/^ +/, '').length; };
  const stripLayout = (p) => desc(p, 'linesegarray').forEach((x) => x.remove());
  const stripCtrls = (p) => kids(p, 'run').forEach((r) => kids(r, 'ctrl').forEach((c) => c.remove()));
  const cleanCopy = (p) => { const q = p.cloneNode(true); stripCtrls(q); stripLayout(q); return q; };
  const runCharPr = (p, i = 0) => kids(p, 'run').filter((r) => kids(r, 't').length)[i]?.getAttribute('charPrIDRef') ?? null;

  // p 의 글자 조각을 segs=[[글자, charPrIDRef|null]] 로 다시 만든다. 조각 안의 조판 설정은 새 첫 조각으로 옮긴다.
  function setRuns(p, segs) {
    const runs = kids(p, 'run');
    if (!runs.length) throw new Error('글자 조각이 없는 견본 문단');
    const base = runs[0];
    const ctrls = runs.flatMap((r) => kids(r, 'ctrl'));
    segs.forEach(([text, cid], i) => {
      const r = base.cloneNode(false);
      r.setAttribute('charPrIDRef', cid || base.getAttribute('charPrIDRef'));
      if (i === 0) ctrls.forEach((c) => r.append(c));
      const t = p.ownerDocument.createElementNS(HP, 'hp:t');
      t.textContent = text;
      r.append(t);
      p.insertBefore(r, base);
    });
    runs.forEach((r) => r.remove());
    stripLayout(p);
    return p;
  }

  function setCell(tc, text) {
    const sub = kids(tc, 'subList')[0];
    const ps = kids(sub, 'p');
    ps.slice(1).forEach((x) => x.remove());
    setRuns(ps[0], [[text, null]]);
  }

  function tableText(p) {
    const tbl = desc(p, 'tbl')[0];
    return tbl ? desc(tbl, 'tc').map((c) => textOf(c).trim()).join(' ') : '';
  }

  function findProtos(tops) {
    const first = (pred, start, role) => {
      for (let i = start; i < tops.length; i++) if (pred(tops[i])) return i;
      throw new Error(`양식에서 '${role}' 견본을 찾지 못했습니다`);
    };
    const idx = {};
    idx.title = first((p) => tableText(p).includes('제목'), 0, '제목 상자');
    idx.date = first((p) => ownText(p).startsWith('’'), 0, '날짜줄');
    idx.h1 = first((p) => ownText(p).startsWith('□'), 0, '□');
    idx.h2 = first((p) => ownText(p).startsWith('ㅇ'), idx.h1, 'ㅇ');
    idx.h3 = first((p) => ownText(p).startsWith('-'), idx.h1, '-');
    idx.note = first((p) => ownText(p).startsWith('*'), idx.h1, '*');
    idx.spacer = first((p) => ownText(p).startsWith('(여백'), idx.h1, '여백');
    let headEnd = idx.date + 1;
    if (headEnd < tops.length && ownText(tops[headEnd]).startsWith('(여백')) headEnd++;
    const proto = {};
    for (const [k, v] of Object.entries(idx)) proto[k] = tops[v];
    return { proto, idx, headEnd };
  }

  function paragraph(proto, lead, kind, item) {
    const marker = MARKERS[kind];
    let text = String(item.text ?? '').trim();
    if (text.startsWith(marker)) text = text.slice(marker.length).trim();
    const p = cleanCopy(proto[kind]);
    const head = ' '.repeat(lead[kind]) + marker;
    let segs;
    if (kind === 'h2' && item.lead) {
      // 소제목만 굵게: 굵은 모양은 ㅇ 견본, 보통 모양은 - 견본에서 가져온다
      segs = [[`${head} ${String(item.lead).trim()}`, runCharPr(proto.h2)], [` ${text}`, runCharPr(proto.h3)]];
    } else if (kind === 'h2') {
      segs = [[`${head} ${text}`, runCharPr(proto.h3)]];
    } else {
      segs = [[`${head} ${text}`, runCharPr(proto[kind])]];
    }
    return setRuns(p, segs);
  }

  const emptyLike = (proto, kind) => setRuns(cleanCopy(proto[kind]), [['', null]]);

  function buildSection(xml, spec) {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw new Error('양식 본문을 읽지 못했습니다');
    const root = doc.documentElement;
    const tops = kids(root, 'p');
    const { proto, idx, headEnd } = findProtos(tops);
    const lead = Object.fromEntries(Object.keys(MARKERS).map((k) => [k, leadSpaces(proto[k])]));

    // 1) 머리 부분: 제목 칸, 날짜줄
    const titleTbl = desc(proto.title, 'tbl')[0];
    setCell(desc(titleTbl, 'tc').find((tc) => textOf(tc).includes('제목')), String(spec.title).trim());
    const dateP = proto.date;
    const line = `${String(spec.date ?? '').trim()} / ${String(spec.dept ?? '').trim()}`;
    const runs = kids(dateP, 'run').filter((r) => kids(r, 't').length);
    if (runs.length >= 2 && line.startsWith('’') && line.length > 3) {
      setRuns(dateP, [[line.slice(0, 3), runs[0].getAttribute('charPrIDRef')], [line.slice(3), runs[1].getAttribute('charPrIDRef')]]);
    } else {
      setRuns(dateP, [[line, null]]);
    }
    for (const p of tops.slice(idx.date + 1, headEnd)) setRuns(p, [['', null]]);

    // 2) 지울 예시 문단의 조판 설정(꼬리말 등)을 날짜줄로 옮긴다
    const removed = tops.slice(headEnd);
    const moved = removed.flatMap((p) => kids(p, 'run').flatMap((r) => kids(r, 'ctrl')));
    const firstRun = kids(dateP, 'run')[0];
    moved.forEach((ctrl, i) => firstRun.insertBefore(ctrl, firstRun.children[i] ?? null));

    // 3) 예시 문단을 지운다 (견본은 proto 로 잡아 두었다)
    removed.forEach((p) => p.remove());

    // 4) 명세대로 쌓는다
    let seenH1 = false;
    for (const item of spec.body) {
      const kind = item.type;
      if (kind === 'h1') {
        const newPage = item.new_page === true;
        if (seenH1 && !newPage) root.append(emptyLike(proto, 'spacer'));
        seenH1 = true;
        const p = paragraph(proto, lead, 'h1', item);
        p.setAttribute('pageBreak', newPage ? '1' : '0');
        root.append(p);
      } else if (kind in MARKERS) {
        root.append(paragraph(proto, lead, kind, item));
      } else if (kind === 'spacer') {
        root.append(emptyLike(proto, 'spacer'));
      } else {
        throw new Error(`모르는 문단 종류: ${kind}`);
      }
    }
    // 양식 끝의 빈 문단은 붙이지 않는다: 본문이 쪽을 꽉 채우면 그 한 줄 때문에 빈 쪽이 생긴다(녹취록은 길이가 매번 다르다).
    const out = new XMLSerializer().serializeToString(doc).replace(/^<\?xml[^>]*\?>\s*/, '');
    return `${XML_DECL}${out}`;
  }

  function previewText(spec) {
    const lines = [spec.title, `${spec.date ?? ''} / ${spec.dept ?? ''}`];
    for (const item of spec.body) {
      if (!(item.type in MARKERS)) continue;
      lines.push(`${MARKERS[item.type]}${item.lead ? ` ${item.lead}` : ''} ${item.text ?? ''}`);
    }
    return lines.join('\r\n');
  }

  let jszip;
  function loadJSZip() {
    if (window.JSZip) return Promise.resolve(window.JSZip);
    return jszip || (jszip = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = JSZIP_URL;
      s.onload = () => (window.JSZip ? resolve(window.JSZip) : reject(new Error('JSZip 없음')));
      s.onerror = () => { jszip = null; reject(new Error('압축 라이브러리를 받지 못했습니다')); };
      document.head.append(s);
    }));
  }

  let templateBuf;
  async function loadTemplate() {
    if (templateBuf) return templateBuf;
    const res = await fetch(TEMPLATE_URL);
    if (!res.ok) throw new Error(`공사 양식 파일을 받지 못했습니다 (HTTP ${res.status})`);
    templateBuf = await res.arrayBuffer();
    return templateBuf;
  }

  // spec: {title, date, dept, body: [{type: h1|h2|h3|note|spacer, text, lead?, new_page?}]}
  async function build(spec) {
    if (!String(spec.title ?? '').trim()) throw new Error('제목이 비었습니다');
    if (!spec.body?.length) throw new Error('본문이 비었습니다');
    const [JSZip, buf] = await Promise.all([loadJSZip(), loadTemplate()]);
    const src = await JSZip.loadAsync(buf);
    const names = Object.keys(src.files).filter((n) => !src.files[n].dir);
    names.sort((a, b) => (a === 'mimetype' ? -1 : b === 'mimetype' ? 1 : 0));
    const out = new JSZip();
    for (const name of names) {
      const f = src.files[name];
      let data;
      if (name === SECTION) data = buildSection(await f.async('string'), spec);
      else if (name === PREVIEW) data = previewText(spec);
      else data = await f.async('uint8array');
      out.file(name, data, { date: f.date, compression: STORED.test(name) ? 'STORE' : 'DEFLATE', createFolders: false });
    }
    return out.generateAsync({ type: 'blob', mimeType: 'application/hwp+zip' });
  }

  return { build };
})();
