import { parseDocument } from 'htmlparser2';
import { indexWechatImageReferences } from '../src/wechat-compat.mjs';
import { inlineStyleMap } from './layout-box.mjs';

const isWhite = color => /^(?:white|#fff(?:fff)?|rgba?\(255,255,255(?:,1)?\))$/i
  .test(String(color ?? '').replace(/\s/g, ''));

// 只授权已知纯白底稿中的正文窗口截图，任何一处复用在深色容器中都保留透明度。
function whiteFrameSources(html, themeId) {
  const safe = new Set();
  if (themeId !== 'simple-sketch') return safe;
  const unsafe = new Set();
  function visit(node, white = false) {
    if (!node.name) return;
    const css = inlineStyleMap(node);
    if (node.attribs?.id === 'nice') white = isWhite(css['background-color']);
    else if (css.background || (css['background-image'] && css['background-image'] !== 'none')
      || (css['background-color'] && css['background-color'] !== 'transparent'
      && !isWhite(css['background-color']))) white = false;
    if (node.name === 'img') (white ? safe : unsafe).add(node.attribs.src);
    for (const child of node.children ?? []) visit(child, white);
  }
  for (const node of parseDocument(html).children) visit(node);
  for (const source of unsafe) safe.delete(source);
  return safe;
}

const isContent = node => node.type === 'tag' || (node.type === 'text' && node.data.trim());
const isHeading = node => /^h[1-6]$/.test(node.name);
const textBreaks = new Set(['section', 'div', 'li', 'p', 'pre', 'tr', 'blockquote', 'figure']);

function textForPart(nodes, imageMap) {
  const text = node => {
    if (node.type === 'text') return node.data;
    if (node.name === 'br') return '\n';
    if (node.name === 'img') {
      const record = imageMap.get(node.attribs.src);
      return record?.origin === 'generated' ? node.attribs.alt || record.alt || '' : '';
    }
    const value = (node.children ?? []).map(text).join('');
    return (isHeading(node) || textBreaks.has(node.name)) ? value + '\n' : value;
  };
  return nodes.map(text).join('').trim();
}

// 只在 #nice 直接子节点之间切分；保留已渲染好的标题和图组，绝不重新编号。
// 使用原串切片，避免 DOM 重建改变内联样式、实体、背景地址或代码中的空格。
function splitAtBlock(html, images, byChapter = false) {
  const doc = parseDocument(html, { withStartIndices: true, withEndIndices: true });
  const roots = doc.children.filter(isContent);
  const wrapper = roots.length === 1 && roots[0].attribs?.id === 'nice' ? roots[0] : doc;
  const nodes = wrapper.children.filter(isContent);
  if (nodes.length < 2) return null;
  const mid = nodes.length / 2;
  const choices = nodes.map((node, index) => {
    const left = nodes[index - 1];
    const cut = left?.name === 'hr' && isHeading(node) && index > 1 ? index - 1 : index;
    const orphan = isHeading(nodes[cut - 1] ?? {}) || nodes[cut - 1]?.name === 'hr';
    // 优先从靠近中间的标题前断开，尽可能让分割线随标题进入下一段。
    const score = Math.abs(cut - mid) + (orphan ? mid : 0) - (isHeading(node) ? mid / 2 : 0);
    return { cut, score };
  }).slice(1);
  // 手动分段按 H1 切。开篇和第一节一起复制，避免只有开篇或只有封图的一段。
  const cuts = byChapter ? nodes.flatMap((node, i) => node.name === 'h1' ? [i] : [])
    .slice(1).map(i => choices[i - 1].cut) : [];
  if (!cuts.length) cuts.push(choices.reduce((a, b) => a.score <= b.score ? a : b).cut);
  const start = wrapper === doc ? 0 : wrapper.children[0].startIndex;
  const end = wrapper === doc ? html.length : html.lastIndexOf('</', wrapper.endIndex);
  if (cuts.some(i => !(start < nodes[i].startIndex && nodes[i].startIndex < end))) return null;
  const imageMap = new Map(images.map(img => [img.url, img]));
  const opening = html.slice(0, start);
  const closing = html.slice(end);
  return [0, ...cuts].map((from, index) => {
    const to = cuts[index] ?? nodes.length;
    const fragment = opening + html.slice(from === 0 ? start : nodes[from].startIndex,
      to === nodes.length ? end : nodes[to].startIndex) + closing;
    const refs = indexWechatImageReferences(fragment, { sources: imageMap.keys() });
    const used = new Set(refs.occurrences.map(ref => ref.source));
    return {
      html: fragment,
      images: images.filter(img => used.has(img.url)),
      text: textForPart(nodes.slice(from, to), imageMap),
    };
  });
}

const capacityReasons = new Set(['singleImageLimit', 'htmlLimit', 'totalImageLimit']);

/**
 * copyRenderedArticle 的兼容模式会给无法携带的资源留图位。交互复制不能把
 * 该中间结果交给用户。先试整篇，再试等尺寸紧凑编码，最后逐段独立验收。
 * 所有阶段共用原来的单图、HTML、资源与源文件限制，并且从不写系统剪贴板。
 */
export async function planCompleteCopy(options, renderCopy) {
  const { html, images = [], text = '', readBinary, transformImage, themeId } = options;
  const article = { html, images, text };
  const bytesByFile = new Map();
  const common = {
    ...options,
    embedImages: true,
    _clipboard: { write() {} },
    readBinary: async file => {
      const key = file?.path ?? file;
      if (!bytesByFile.has(key)) bytesByFile.set(key, await readBinary(file));
      return bytesByFile.get(key);
    },
  };
  const attempt = async (input, encode) => {
    let result;
    try {
      result = await renderCopy({ ...common, ...input, transformImage: encode });
    } catch (error) {
      if (error?.code === 'COPY_HTML_LIMIT') return null;
      throw error;
    }
    const reasons = result.stats.degradationReasons;
    const failed = Object.keys(reasons).find(code => reasons[code] && !capacityReasons.has(code));
    if (failed || result.stats.resources.stale) {
      throw new Error('有图片未能处理，未写入剪贴板。' + (result.warnings[0] ?? '请检查图片引用'));
    }
    return Object.values(reasons).some(count => count > 0)
      ? null : { ...result, text: input.text };
  };

  const original = await attempt(article, transformImage);
  const chapters = options.forceSplit ? splitAtBlock(html, images, true) : null;
  if (original && !chapters) return { parts: [original], optimized: false };
  let compact;
  if (typeof transformImage?.compact === 'function') {
    const white = whiteFrameSources(html, themeId);
    compact = (bytes, file, mimeType, record) => transformImage.compact(
      bytes, file, mimeType, record, { whiteFrame: white.has(record.url) },
    );
    if (!chapters) {
      const optimized = await attempt(article, compact);
      if (optimized) return { parts: [optimized], optimized: true };
    }
  }

  const parts = [];
  let optimized = false;
  const divide = async (input, children = splitAtBlock(input.html, input.images)) => {
    if (!children) {
      throw new Error('单个段落或图片组超过复制容量，未写入剪贴板。请拆开图片组或缩小大图后重试。');
    }
    for (const child of children) {
      // 分段时尽量保留原编码；只有这一段放不下时才再次压缩。
      let result = await attempt(child, transformImage);
      if (!result && compact) {
        result = await attempt(child, compact);
        if (result) optimized = true;
      }
      if (result) parts.push(result);
      else await divide(child);
    }
  };
  await divide(article, chapters ?? undefined);
  return { parts, optimized };
}
